import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_NOTIFICATION_PREFS,
  NOTIFICATION_EVENTS,
  type NotificationEventPrefs,
} from '../../../src/shared/notifications';
import type { CoreView } from '../../../src/shared/contracts/core';
import type { HealthReport } from '../../../src/shared/contracts/health';
import type { ProjectSetup } from '../../../src/shared/contracts/projectSetup';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Bridge } from '../bridge';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import { ClockProvider } from '../ui';
import type { Team } from '../../../src/shared/contracts/team';
import {
  GLOBAL_SETTINGS_TABS,
  GlobalSettingsSection,
  movedInPool,
  poolHas,
  tierEntryOf,
  PROJECT_SETTINGS_TABS,
  ProjectSettingsSection,
  SettingsSection,
  type GlobalSettingsTab,
  type ProjectSettingsTab,
} from './Sections';

const noop = () => undefined;
const MIN = 60_000;
const NOW = new Date(2026, 10, 20, 18, 0).getTime();

function createBridge(handlers: Partial<Record<HostRequestName, (params: any) => any>> = {}): Bridge {
  return {
    host: async (name: HostRequestName, params: unknown) => {
      const fn = handlers[name];
      if (!fn) {
        return { ok: false, error: { code: 'not_found', issues: ['unhandled'] } } as never;
      }
      return { ok: true, value: await fn(params) } as never;
    },
    request: async () => ({ ok: false, error: { code: 'not_found', issues: ['unhandled'] } }) as never,
    onChanges: () => noop,
    on: () => noop,
    onShow: () => noop,
    onShowFile: () => noop,
    onShowSlice: () => noop,
    onSay: () => noop,
    onRefresh: () => noop,
    onAsk: () => noop,
    watchView: () => noop,
  } as unknown as Bridge;
}

const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setWebAdapter(on = true) {
  if (!on) {
    registerHostAdapter(null);
    return;
  }
  registerHostAdapter({
    kind: 'web',
    platformLabel: 'this server',
    capabilities: buildCapabilities('web'),
    isStandaloneApp: true,
  });
}

function setElectronAdapter() {
  registerHostAdapter({
    kind: 'electron',
    platformLabel: 'this Mac',
    capabilities: buildCapabilities('electron'),
    isStandaloneApp: true,
  });
}

// Minimal DOM shim so React 19 `createRoot` + click events run deterministically in plain Node
class FakeNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, { fn: (event: any) => void; capture: boolean }[]>();
  disabled = false;
  hidden = false;
  type = '';
  scrollTop = 0;
  scrollHeight = 0;
  private _text = '';

  constructor(tag: string, doc: FakeDocument, nodeType = 1) {
    this.nodeType = nodeType;
    this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : nodeType === 11 ? '#document-fragment' : tag.toUpperCase();
    this.tagName = this.nodeName;
    this.ownerDocument = doc;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) {
      return null;
    }
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get namespaceURI(): string {
    return 'http://www.w3.org/1999/xhtml';
  }
  get nodeValue(): string {
    return this._text;
  }
  set nodeValue(next: string) {
    this._text = next ?? '';
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) {
      return this._text;
    }
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(next: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = String(next ?? '');
      return;
    }
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes = [];
    if (next) {
      this.appendChild(this.ownerDocument.createTextNode(String(next)));
    }
  }
  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(next: string) {
    this.attrs.set('class', next);
  }
  appendChild(child: FakeNode): FakeNode {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (child.nodeType === 11) {
      for (const one of [...child.childNodes]) {
        this.insertBefore(one, ref);
      }
      return child;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    if (!ref) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx >= 0) {
        this.childNodes.splice(idx, 0, child);
      } else {
        this.childNodes.push(child);
      }
    }
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === 'disabled') {
      this.disabled = true;
    }
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') {
      this.disabled = false;
    }
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type: string, fn: (event: any) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (event: any) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) {
      return;
    }
    this.listeners.set(
      type,
      list.filter((entry) => entry.fn !== fn || entry.capture !== capture),
    );
  }
  dispatchEvent(event: Record<string, any>): boolean {
    const chain: FakeNode[] = [this];
    let cur: FakeNode | null = this.parentNode;
    while (cur) {
      chain.unshift(cur);
      cur = cur.parentNode;
    }
    let stopped = false;
    const evt: Record<string, any> = {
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
    const callPhase = (node: FakeNode, capture: boolean) => {
      for (const entry of [...(node.listeners.get(String(evt.type)) ?? [])].filter((item) => item.capture === capture)) {
        evt.currentTarget = node;
        entry.fn(evt);
        if (stopped) {
          break;
        }
      }
    };
    for (const node of chain) {
      if (stopped) {
        break;
      }
      callPhase(node, true);
    }
    if (evt.bubbles !== false) {
      for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
        callPhase(chain[i], false);
      }
    }
    return !evt.defaultPrevented;
  }
  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1 && predicate(child)) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

class FakeDocument extends FakeNode {
  body: FakeNode;
  documentElement: FakeNode;
  activeElement: FakeNode | null = null;
  defaultView: any = null;
  oninput: any = null;
  onchange: any = null;

  constructor() {
    super('#document', null as unknown as FakeDocument, 9);
    this.ownerDocument = this;
    this.documentElement = new FakeNode('html', this);
    this.body = new FakeNode('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  createElement(tag: string): FakeNode {
    return new FakeNode(tag, this, 1);
  }
  createElementNS(_ns: string, tag: string): FakeNode {
    return new FakeNode(tag, this, 1);
  }
  createTextNode(text: string): FakeNode {
    const node = new FakeNode('#text', this, 3);
    node.nodeValue = text;
    return node;
  }
  createComment(text: string): FakeNode {
    const node = new FakeNode('#comment', this, 8);
    node.nodeValue = text;
    return node;
  }
  createDocumentFragment(): FakeNode {
    return new FakeNode('#document-fragment', this, 11);
  }
}

function installFakeDom() {
  const saved = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    Node: (globalThis as any).Node,
    HTMLElement: (globalThis as any).HTMLElement,
    fetch: (globalThis as any).fetch,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = new FakeDocument();
  const FakeIFrame = class {};
  let rafId = 1;
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const raf = (cb: (t: number) => void) => {
    const id = rafId++;
    const timer = setTimeout(() => {
      rafTimers.delete(id);
      cb(Date.now());
    }, 0);
    rafTimers.set(id, timer);
    return id;
  };
  const caf = (id: number) => {
    const timer = rafTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      rafTimers.delete(id);
    }
  };
  const win = {
    document: doc,
    innerWidth: 1400,
    innerHeight: 900,
    Node: FakeNode,
    HTMLElement: FakeNode,
    HTMLIFrameElement: FakeIFrame,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
  };
  doc.defaultView = win;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).Node = FakeNode;
  (globalThis as any).HTMLElement = FakeNode;
  (globalThis as any).requestAnimationFrame = raf;
  (globalThis as any).cancelAnimationFrame = caf;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).fetch = async (url: string) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.includes('/api/logs')
        ? { ok: true, lines: ['[info] mock log line'], projectName: 'demo' }
        : url.includes('/api/uploads')
          ? { ok: true, files: [], totalBytes: 0 }
          : url.includes('/api/server/ops')
            ? { ok: true, engines: [], coldBackups: [], cliHealth: [] }
            : { ok: true },
  });
  return {
    doc,
    restore() {
      (globalThis as any).window = saved.window;
      (globalThis as any).document = saved.document;
      (globalThis as any).Node = saved.Node;
      (globalThis as any).HTMLElement = saved.HTMLElement;
      (globalThis as any).fetch = saved.fetch;
      for (const timer of rafTimers.values()) {
        clearTimeout(timer);
      }
      (globalThis as any).requestAnimationFrame = saved.requestAnimationFrame;
      (globalThis as any).cancelAnimationFrame = saved.cancelAnimationFrame;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

function click(node: FakeNode) {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
}

function tabsIn(container: FakeNode) {
  return container.findAll((node) => node.getAttribute('role') === 'tab');
}

function tabByLabel(container: FakeNode, label: string): FakeNode {
  const found = tabsIn(container).find((node) => node.textContent === label);
  assert.ok(found, `Expected tab "${label}" to exist`);
  return found;
}

const sampleSetup: ProjectSetup = {
  root: '/work/demo',
  open: false,
  openedAt: 0,
  hidden: false,
  items: [
    {
      id: 'check',
      title: 'Set up tests for this project',
      detail: 'Relay needs a test command before merging slices.',
      state: 'todo',
      actions: [{ id: 'setCheck', label: 'Set test command' }],
    },
  ],
};

const sampleHealth: HealthReport = {
  now: [
    {
      kind: 'slow_screen',
      severity: 'warning',
      what: 'The Roadmap screen took 1.4 s to open.',
      count: 2,
      ids: ['roadmap-1'],
      at: NOW - 10 * MIN,
    },
  ],
  earlier: [],
  checkedAt: NOW - 5 * MIN,
  file: '~/.relay/health.json',
};

const sampleCore: CoreView = {
  on: true,
  main: 'main',
  baseline: {
    state: 'passed',
    running: false,
    recipe: null,
    at: NOW - 60 * MIN,
    tookMs: 12_000,
    commit: 'abc1234',
    tail: null,
    missing: [],
    hooks: [],
  },
  need: null,
  outside: [],
};

suite('Split Settings: Project Settings vs Global Settings', () => {
  teardown(() => {
    registerHostAdapter(null);
  });

  test('exports Project Settings and Global Settings tab definitions matching router routes', () => {
    assert.deepEqual(PROJECT_SETTINGS_TABS, [
      ['general', 'General'],
      ['approvals', 'Approvals'],
      ['tests', 'Tests'],
      ['logs', 'Logs'],
    ]);
    assert.deepEqual(GLOBAL_SETTINGS_TABS, [
      ['general', 'General'],
      ['notifications', 'Notifications'],
      ['server', 'Server'],
      ['logs', 'Logs'],
      ['health', 'Health'],
    ]);
  });

  test('ProjectSettingsSection static markup shows only project-scoped tabs and setup banner', () => {
    setElectronAdapter();
    const electronHtml = renderToStaticMarkup(
      <ClockProvider>
        <ProjectSettingsSection
          bridge={createBridge()}
          setup={sampleSetup}
          core={sampleCore}
          now={NOW}
          projectId="proj-1"
          onSetupFix={noop}
          onSetupHide={noop}
          onRemove={noop}
        />
      </ClockProvider>,
    );
    assert.match(electronHtml, /<h1 class="k-page-title">Project Settings<\/h1>/);
    assert.deepEqual(
      [...electronHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => `${m[2]}${m[1] === 'true' ? ' (open)' : ''}`),
      ['General (open)', 'Approvals', 'Tests'],
    );
    assert.match(electronHtml, /Left to set up in this project/);
    assert.match(electronHtml, /Set up tests for this project/);
    assert.doesNotMatch(electronHtml, /Relay noticed about itself/);
    assert.doesNotMatch(electronHtml, /Theme|Notifications|Start Relay when you log in/);

    setWebAdapter(true);
    const webWithProjectHtml = renderToStaticMarkup(
      <ClockProvider>
        <ProjectSettingsSection
          bridge={createBridge()}
          setup={undefined}
          now={NOW}
          projectId="proj-1"
          onSetupFix={noop}
          onSetupHide={noop}
        />
      </ClockProvider>,
    );
    assert.deepEqual(
      [...webWithProjectHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => m[2]),
      ['General', 'Approvals', 'Tests', 'Logs'],
    );
    assert.match(webWithProjectHtml, /<b>Staged uploads<\/b>/);

    const webWithoutProjectHtml = renderToStaticMarkup(
      <ClockProvider>
        <ProjectSettingsSection
          bridge={createBridge()}
          setup={undefined}
          now={NOW}
          onSetupFix={noop}
          onSetupHide={noop}
        />
      </ClockProvider>,
    );
    assert.deepEqual(
      [...webWithoutProjectHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => m[2]),
      ['General', 'Approvals', 'Tests'],
    );
  });

  test('GlobalSettingsSection static markup shows only global tabs and health tab empty/populated states', () => {
    setElectronAdapter();
    const electronHtml = renderToStaticMarkup(
      <ClockProvider>
        <GlobalSettingsSection
          bridge={createBridge()}
          health={sampleHealth}
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.match(electronHtml, /<h1 class="k-page-title">Settings<\/h1>/);
    assert.deepEqual(
      [...electronHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => `${m[2]}${m[1] === 'true' ? ' (open)' : ''}`),
      ['General (open)', 'Notifications', 'Health'],
    );
    assert.doesNotMatch(electronHtml, /Relay noticed about itself/, 'health findings are not shown as a top banner on General');
    assert.doesNotMatch(electronHtml, /Left to set up in this project|Relay’s new core|Remove this project from Relay/);

    const populatedHealthHtml = renderToStaticMarkup(
      <ClockProvider>
        <GlobalSettingsSection
          bridge={createBridge()}
          health={sampleHealth}
          activeTab="health"
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.match(populatedHealthHtml, /Relay noticed about itself/);
    assert.match(populatedHealthHtml, /The Roadmap screen took 1\.4 s to open\./);
    assert.match(populatedHealthHtml, />Copy report<\/button>/);
    assert.match(populatedHealthHtml, />Dismiss<\/button>/);

    const emptyHealthHtml = renderToStaticMarkup(
      <ClockProvider>
        <GlobalSettingsSection
          bridge={createBridge()}
          health={{ now: [], earlier: [], checkedAt: NOW, file: null }}
          activeTab="health"
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.match(emptyHealthHtml, /Nothing noticed — Relay looks healthy\./);

    setWebAdapter(true);
    const webHtml = renderToStaticMarkup(
      <ClockProvider>
        <GlobalSettingsSection
          bridge={createBridge()}
          health={sampleHealth}
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.deepEqual(
      [...webHtml.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => m[2]),
      ['General', 'Notifications', 'Server', 'Logs', 'Health'],
    );
    assert.match(webHtml, /<p class="k-empty">Reading…<\/p>/);
    assert.doesNotMatch(webHtml, /k-settings/);
  });

  test('legacy SettingsSection remains intact for Shell backward compatibility', () => {
    setElectronAdapter();
    const html = renderToStaticMarkup(
      <ClockProvider>
        <SettingsSection
          bridge={createBridge()}
          setup={undefined}
          health={undefined}
          now={NOW}
          onSetupFix={noop}
          onSetupHide={noop}
          onCopyHealth={noop}
          onClearHealth={noop}
        />
      </ClockProvider>,
    );
    assert.deepEqual(
      [...html.matchAll(/role="tab" class="k-tab" aria-selected="(true|false)">([^<]+)<\/button>/g)].map((m) => `${m[2]}${m[1] === 'true' ? ' (open)' : ''}`),
      ['General (open)', 'Approvals', 'Tests'],
    );
  });
});

suite('Split Settings: interactive scoping & controlled tab callbacks', () => {
  let dom: ReturnType<typeof installFakeDom>;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    dom = installFakeDom();
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(container as unknown as Element);
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    registerHostAdapter(null);
    dom.restore();
  });

  test('ProjectSettingsSection scopes all project controls and supports controlled activeTab + onTabChange', async () => {
    setWebAdapter(true);
    const bridge = createBridge({
      'host.app.get': () => ({ startAtLogin: true, notify: true, newCore: true }),
      'host.release.settings': () => ({ byItself: false, pullRequests: true, recipe: 'Tag the version and push', proved: '', saved: { kind: 'tag' }, suggestion: null }),
      'host.tests.get': () => ({ last: null, budgetMinutes: 3, command: 'npm test', over: false, effortFollowsSize: true }),
    });

    const changes: ProjectSettingsTab[] = [];
    const renderControlled = async (activeTab: ProjectSettingsTab) => {
      await act(async () => {
        root.render(
          <ClockProvider>
            <ProjectSettingsSection
              bridge={bridge}
              setup={sampleSetup}
              core={sampleCore}
              now={NOW}
              projectId="proj-1"
              activeTab={activeTab}
              onTabChange={(next) => changes.push(next)}
              onSetupFix={noop}
              onSetupHide={noop}
              onRemove={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });
    };

    await renderControlled('general');
    assert.ok(container.textContent.includes('Relay’s new core'));
    assert.ok(container.textContent.includes('Ready to build'));
    assert.ok(container.textContent.includes('Staged uploads'));
    assert.ok(container.textContent.includes('Remove this project from Relay'));
    assert.ok(!container.textContent.includes('Theme'));
    assert.ok(!container.textContent.includes('Notifications'));

    // Controlled: clicking Approvals fires onTabChange without mutating internal tab state
    await act(async () => {
      click(tabByLabel(container, 'Approvals'));
    });
    assert.deepEqual(changes, ['approvals']);
    assert.equal(tabByLabel(container, 'General').getAttribute('aria-selected'), 'true');

    // Router updates activeTab -> Approvals renders release settings
    await renderControlled('approvals');
    assert.equal(tabByLabel(container, 'Approvals').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Release by itself'));
    assert.ok(container.textContent.includes('Open pull requests instead of merging'));
    assert.ok(container.textContent.includes('How this project is released'));
    assert.ok(container.textContent.includes('Things you have allowed'));

    // Router updates activeTab -> Tests renders TestsTab
    await renderControlled('tests');
    assert.equal(tabByLabel(container, 'Tests').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Time budget for the full run'));

    // Router updates activeTab -> Logs renders project logs ONLY (no server/project switcher)
    await renderControlled('logs');
    assert.equal(tabByLabel(container, 'Logs').getAttribute('aria-selected'), 'true');
    assert.equal(container.findAll((node) => node.getAttribute('aria-label') === 'Log source').length, 0);
    assert.ok(container.textContent.includes('demo · relay.log'));
  });

  test('ProjectSettingsSection supports `tab` alias and uncontrolled internal tab switching', async () => {
    setElectronAdapter();
    const bridge = createBridge({
      'host.app.get': () => ({ startAtLogin: true, notify: true, newCore: false }),
      'host.tests.get': () => ({ last: null, budgetMinutes: 5, command: 'node --test', over: false, effortFollowsSize: true }),
    });
    const changes: ProjectSettingsTab[] = [];

    // `tab` alias acts as controlled prop
    await act(async () => {
      root.render(
        <ClockProvider>
          <ProjectSettingsSection
            bridge={bridge}
            setup={undefined}
            now={NOW}
            tab="tests"
            onTabChange={(next) => changes.push(next)}
            onSetupFix={noop}
            onSetupHide={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'Tests').getAttribute('aria-selected'), 'true');
    await act(async () => {
      click(tabByLabel(container, 'General'));
    });
    assert.deepEqual(changes, ['general']);
    assert.equal(tabByLabel(container, 'Tests').getAttribute('aria-selected'), 'true');

    // Uncontrolled mode switches tabs internally and still notifies onTabChange
    const uncontrolledChanges: ProjectSettingsTab[] = [];
    await act(async () => {
      root.render(
        <ClockProvider>
          <ProjectSettingsSection
            bridge={bridge}
            setup={undefined}
            now={NOW}
            onTabChange={(next) => uncontrolledChanges.push(next)}
            onSetupFix={noop}
            onSetupHide={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'General').getAttribute('aria-selected'), 'true');
    await act(async () => {
      click(tabByLabel(container, 'Tests'));
      await flushMicrotasks();
    });
    assert.deepEqual(uncontrolledChanges, ['tests']);
    assert.equal(tabByLabel(container, 'Tests').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Time budget for the full run'));
  });

  test('Global Settings › General edits the three model tiers live: add, reorder, remove, each saved, a problem said', async () => {
    setElectronAdapter();
    const team: Team = {
      agents: [],
      runners: ['Claude Code', 'Antigravity'],
      problems: [],
      catalog: {
        'Claude Code': { models: [{ id: 'haiku', label: 'Haiku 5.5' }, { id: 'opus', label: 'Opus 5.5' }], efforts: [], modes: [] },
        Antigravity: { models: [{ id: 'gemini-4-argon', label: 'Gemini 4 Argon' }], efforts: [], modes: [] },
      },
      topics: [],
    };
    const stored = { fast: ['Claude Code/haiku', 'Antigravity/gemini-4-argon'], standard: [] as string[], deep: [] as string[], effort: { fast: 'low', standard: 'medium', deep: 'high' } };
    const saved: unknown[] = [];
    let refuse: string | null = null;
    const bridge = {
      ...createBridge({
        'host.theme.get': () => ({ theme: 'original' }),
        'host.app.get': () => ({ startAtLogin: false, notify: false }),
        'host.tiers.get': () => structuredClone(stored),
        'host.tiers.set': (params: Record<string, string[]>) => {
          saved.push(params);
          if (refuse) {
            return { problem: refuse };
          }
          Object.assign(stored, params);
          return { problem: null };
        },
      }),
      peekView: (view: string) => (view === 'team' ? team : undefined),
    } as unknown as Bridge;
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection bridge={bridge} health={sampleHealth} activeTab="general" onCopyHealth={noop} onClearHealth={noop} />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    const text = () => container.textContent;
    assert.ok(text().includes('Model tiers'));
    for (const label of ['Fast / Low', 'Standard / Medium', 'Deep / High']) {
      assert.ok(text().includes(label), `${label} is shown`);
    }
    assert.ok(text().includes('Claude Code · Haiku 5.5'));
    assert.ok(text().includes('Antigravity · Gemini 4 Argon'));
    assert.ok(text().includes('Not set: agents on this tier run on their own model.'));
    const byLabel = (label: string) => {
      const found = container.findAll((node) => node.getAttribute('aria-label') === label)[0];
      assert.ok(found, `Expected "${label}"`);
      return found;
    };
    const pickOption = async (listLabel: string, optionText: string) => {
      const list = container.findAll((node) => node.getAttribute('role') === 'listbox' && node.getAttribute('aria-label') === listLabel)[0];
      assert.ok(list, `Expected list "${listLabel}"`);
      const option = list.findAll((node) => node.getAttribute('role') === 'option' && node.textContent.includes(optionText))[0];
      assert.ok(option, `Expected option "${optionText}"`);
      await act(async () => {
        option.dispatchEvent({ type: 'mousedown', bubbles: true, cancelable: true, button: 0 });
        await flushMicrotasks();
      });
    };

    // Reorder: the second entry moves up, and the whole pool is saved in its new order
    assert.equal(byLabel('Move Claude Code/haiku up').disabled, true, 'the first cannot move up');
    await act(async () => {
      click(byLabel('Move Antigravity/gemini-4-argon up'));
      await flushMicrotasks();
    });
    assert.deepEqual(saved.at(-1), { fast: ['Antigravity/gemini-4-argon', 'Claude Code/haiku'] });
    assert.ok(text().indexOf('Antigravity · Gemini 4 Argon') < text().indexOf('Claude Code · Haiku 5.5'));

    // Add: a tool and a model picked from those set up, added to the end of the Deep tier
    const deepAdd = container.findAll((node) => node.getAttribute('aria-label') === 'Deep / High: add')[0].findAll((node) => node.tagName === 'BUTTON')[0];
    assert.equal(deepAdd.disabled, true, 'nothing to add before a model is chosen');
    await pickOption('Deep / High: model to add', 'Opus 5.5');
    await act(async () => {
      click(deepAdd);
      await flushMicrotasks();
    });
    assert.deepEqual(saved.at(-1), { deep: ['Claude Code/opus'] });
    assert.ok(text().includes('Claude Code · Opus 5.5'));

    // Remove: the entry leaves its pool, which is saved without it
    await act(async () => {
      click(byLabel('Remove Claude Code/haiku'));
      await flushMicrotasks();
    });
    assert.deepEqual(saved.at(-1), { fast: ['Antigravity/gemini-4-argon'] });

    // A refused change: its problem is said inline and the tiers are read again as they are
    refuse = 'Codex is not set up';
    await act(async () => {
      click(byLabel('Remove Antigravity/gemini-4-argon'));
      await flushMicrotasks();
      await flushMicrotasks();
    });
    assert.deepEqual(saved.at(-1), { fast: [] });
    assert.ok(container.findAll((node) => node.getAttribute('role') === 'alert' && node.textContent === 'Codex is not set up').length === 1);
    assert.ok(text().includes('Antigravity · Gemini 4 Argon'), 'the refused removal is undone');

    // Pure helpers
    assert.deepEqual(movedInPool(['a/1', 'b/2', 'c/3'], 2, 1), ['a/1', 'b/2', 'c/3']);
    assert.deepEqual(movedInPool(['a/1', 'b/2', 'c/3'], 1, 1), ['a/1', 'c/3', 'b/2']);
    assert.deepEqual(tierEntryOf('Claude Code/haiku', team.runners), { runner: 'Claude Code', model: 'haiku' });
    assert.deepEqual(tierEntryOf('Codex/gpt-6', team.runners), { runner: 'Codex', model: 'gpt-6' });
    assert.deepEqual(tierEntryOf('haiku', team.runners), { runner: '', model: 'haiku' }, 'an entry written by hand with no AI tool keeps its whole name');
    assert.equal(poolHas(['Claude Code/haiku'], 'Claude Code/Haiku'), true, 'the same entry in another case is already there');
    assert.equal(poolHas(['Claude Code/haiku'], 'Claude Code/opus'), false);
  });

  test('the model tiers stay out of General when they cannot be read', async () => {
    setElectronAdapter();
    const bridge = createBridge({
      'host.theme.get': () => ({ theme: 'original' }),
      'host.app.get': () => ({ startAtLogin: false, notify: false }),
    });
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection bridge={bridge} health={sampleHealth} activeTab="general" onCopyHealth={noop} onClearHealth={noop} />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.ok(container.textContent.includes('Theme'));
    assert.ok(!container.textContent.includes('Model tiers'));
  });

  test('GlobalSettingsSection scopes global controls and supports controlled activeTab, tab alias, and uncontrolled mode', async () => {
    setElectronAdapter();
    const electronBridge = createBridge({
      'host.theme.get': () => ({ theme: 'midnight' }),
      'host.app.get': () => ({ startAtLogin: true, notify: false, newCore: true }),
    });

    const changes: GlobalSettingsTab[] = [];
    const copied: number[] = [];
    const cleared: number[] = [];

    const renderGlobal = async (activeTab?: GlobalSettingsTab) => {
      await act(async () => {
        root.render(
          <ClockProvider>
            <GlobalSettingsSection
              bridge={electronBridge}
              health={sampleHealth}
              activeTab={activeTab}
              onTabChange={(next) => changes.push(next)}
              onCopyHealth={() => copied.push(1)}
              onClearHealth={() => cleared.push(1)}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });
    };

    await renderGlobal('general');
    assert.ok(container.textContent.includes('Start Relay when you log in'));
    assert.ok(container.textContent.includes('Theme'));
    assert.equal(
      container.findAll((node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === 'Notifications').length,
      0,
      'Notifications switch is moved out of Global Settings › General',
    );
    assert.ok(!container.textContent.includes('Only for what needs you'));
    assert.ok(!container.textContent.includes('Relay’s new core'));
    assert.ok(!container.textContent.includes('Remove this project from Relay'));

    // Controlled click fires onTabChange without switching until parent updates activeTab
    await act(async () => {
      click(tabByLabel(container, 'Health'));
    });
    assert.deepEqual(changes, ['health']);
    assert.equal(tabByLabel(container, 'General').getAttribute('aria-selected'), 'true');

    await renderGlobal('health');
    assert.equal(tabByLabel(container, 'Health').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Relay noticed about itself'));
    assert.ok(container.textContent.includes('The Roadmap screen took 1.4 s to open.'));

    const copyBtn = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Copy report')[0];
    const dismissBtn = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === 'Dismiss')[0];
    assert.ok(copyBtn && dismissBtn);
    await act(async () => {
      click(copyBtn);
      click(dismissBtn);
    });
    assert.equal(copied.length, 1);
    assert.equal(cleared.length, 1);

    // Web mode: Server and Logs tabs work and Logs is locked to server logs only
    setWebAdapter(true);
    const webBridge = createBridge({
      'host.theme.get': () => ({ theme: 'original' }),
      'host.app.get': () => ({ startAtLogin: true, notify: true }),
    });
    const webChanges: GlobalSettingsTab[] = [];
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={webBridge}
            health={sampleHealth}
            tab="server"
            onTabChange={(next) => webChanges.push(next)}
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'Server').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Server operations & CLI health'));

    await act(async () => {
      click(tabByLabel(container, 'Logs'));
    });
    assert.deepEqual(webChanges, ['logs']);

    // Uncontrolled web mode switches to Logs and hides the Server/Project toggle
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={webBridge}
            health={sampleHealth}
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      click(tabByLabel(container, 'Logs'));
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'Logs').getAttribute('aria-selected'), 'true');
    assert.equal(container.findAll((node) => node.getAttribute('aria-label') === 'Log source').length, 0);
    assert.ok(container.textContent.includes('relay-server'));
  });

  test('GlobalSettingsSection handles VS Code theme=null gracefully in uncontrolled and controlled modes', async () => {
    setElectronAdapter();
    const vscodeBridge = createBridge({
      'host.theme.get': () => ({ theme: null }),
      'host.app.get': () => null,
    });

    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={vscodeBridge}
            health={{ now: [], earlier: [], checkedAt: NOW, file: null }}
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.deepEqual(
      tabsIn(container).map((node) => node.textContent),
      ['Health'],
    );
    assert.equal(tabByLabel(container, 'Health').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Nothing noticed — Relay looks healthy.'));

    // Explicit controlled activeTab="general" stays accessible with an informative message
    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={vscodeBridge}
            health={{ now: [], earlier: [], checkedAt: NOW, file: null }}
            activeTab="general"
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });
    assert.equal(tabByLabel(container, 'General').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Theme and notifications follow your editor’s settings.'));
  });

  test('ProjectSettingsSection resets and re-fetches per-project state when projectId changes on one shared bridge', async () => {
    setWebAdapter(true);
    let currentProject = 'proj-1';
    const deferredAppGets: { project: string; resolve: (value: { startAtLogin: boolean; notify: boolean; newCore: boolean }) => void }[] = [];
    const fetchUrls: string[] = [];
    (globalThis as any).fetch = async (url: string) => {
      fetchUrls.push(url);
      if (url.includes('/api/logs')) {
        return url.includes('projectId=proj-2')
          ? { ok: true, status: 200, json: async () => ({ ok: true, lines: ['[info] proj-2 log'], projectName: 'two' }) }
          : { ok: true, status: 200, json: async () => ({ ok: true, lines: ['[info] proj-1 log'], projectName: 'one' }) };
      }
      if (url.includes('/api/uploads')) {
        return url.includes('projectId=proj-2')
          ? { ok: true, status: 200, json: async () => ({ ok: true, files: [], totalBytes: 0 }) }
          : {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                files: [{ uploadId: 'u1', name: 'spec-1.pdf', size: 1024, createdAt: NOW - MIN, path: '/tmp/u1' }],
                totalBytes: 1024,
              }),
            };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const bridge = createBridge({
      'host.app.get': () =>
        new Promise((resolve) => {
          deferredAppGets.push({ project: currentProject, resolve });
        }),
      'host.app.set': () => ({ problem: 'Cannot change core while a slice is building.' }),
      'host.release.settings': () =>
        currentProject === 'proj-1'
          ? { byItself: false, pullRequests: false, recipe: 'Tag the version and push', proved: '', saved: { kind: 'tag' }, suggestion: null }
          : { byItself: true, pullRequests: true, recipe: 'This project is not released', proved: '', saved: { kind: 'none' }, suggestion: null },
      'host.tests.get': () =>
        currentProject === 'proj-1'
          ? { last: null, budgetMinutes: 3, command: 'npm run test:one', over: false, effortFollowsSize: true }
          : { last: null, budgetMinutes: 5, command: 'npm run test:two', over: false, effortFollowsSize: false },
    });

    const renderFor = async (projectId: string, activeTab: ProjectSettingsTab) => {
      currentProject = projectId;
      await act(async () => {
        root.render(
          <ClockProvider>
            <ProjectSettingsSection
              bridge={bridge}
              setup={undefined}
              now={NOW}
              projectId={projectId}
              activeTab={activeTab}
              onSetupFix={noop}
              onSetupHide={noop}
              onRemove={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });
    };

    // 1. Mount proj-1 on general, resolve its appPrefs, trigger a feedback error, and verify uploads
    await renderFor('proj-1', 'general');
    assert.equal(deferredAppGets.length, 1);
    await act(async () => {
      deferredAppGets[0].resolve({ startAtLogin: true, notify: true, newCore: true });
      await flushMicrotasks();
    });
    const coreSwitch = container.findAll((node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === 'Relay’s new core')[0];
    assert.ok(coreSwitch);
    assert.equal(coreSwitch.getAttribute('aria-checked'), 'true');
    assert.ok(container.textContent.includes('1 staged file'));

    await act(async () => {
      click(coreSwitch);
      await flushMicrotasks();
    });
    assert.ok(container.textContent.includes('Cannot change core while a slice is building.'));
    // Resolve the re-read triggered by choosePref('newCore')
    await act(async () => {
      deferredAppGets[1]?.resolve({ startAtLogin: true, notify: true, newCore: true });
      await flushMicrotasks();
    });

    // 2. Switch to proj-2 on the SAME mounted ProjectSettingsSection + bridge
    const countBeforeSwitch = deferredAppGets.length;
    await renderFor('proj-2', 'general');
    assert.equal(deferredAppGets.length, countBeforeSwitch + 1, 're-fetches host.app.get on projectId change');
    assert.ok(!container.textContent.includes('Cannot change core while a slice is building.'), 'clears previous project feedback');
    assert.ok(!container.textContent.includes('1 staged file'), 'does not keep proj-1 staged uploads');
    assert.ok(container.textContent.includes('No uploaded files staged for this project.'), 'loads proj-2 staged uploads');

    // Out-of-order stale response from an earlier proj-1 request must be ignored
    const staleIdx = countBeforeSwitch - 1;
    const currentIdx = countBeforeSwitch;
    // Simulate a second switch to test out-of-order resolution cleanly: proj-2 -> proj-1 -> proj-2
    await renderFor('proj-1', 'general');
    const reqForProj1 = deferredAppGets.at(-1)!;
    await renderFor('proj-2', 'general');
    const reqForProj2 = deferredAppGets.at(-1)!;
    assert.equal(reqForProj1.project, 'proj-1');
    assert.equal(reqForProj2.project, 'proj-2');
    assert.notEqual(staleIdx, currentIdx);

    // Resolve proj-2 first (newCore: false), then stale proj-1 (newCore: true) -> proj-2's false must win!
    await act(async () => {
      reqForProj2.resolve({ startAtLogin: true, notify: true, newCore: false });
      await flushMicrotasks();
    });
    await act(async () => {
      reqForProj1.resolve({ startAtLogin: true, notify: true, newCore: true });
      await flushMicrotasks();
    });
    const proj2Switch = container.findAll((node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === 'Relay’s new core')[0];
    assert.equal(proj2Switch.getAttribute('aria-checked'), 'false', 'stale proj-1 response does not overwrite proj-2');

    // 3. ApprovalsTab resets & re-fetches across projectId switches
    await renderFor('proj-1', 'approvals');
    assert.ok(container.textContent.includes('Tag the version and push'));
    await renderFor('proj-2', 'approvals');
    assert.ok(container.textContent.includes('This project is not released'));

    // 4. TestsTab resets & re-fetches across projectId switches
    await renderFor('proj-1', 'tests');
    assert.ok(container.textContent.includes('npm run test:one'));
    await renderFor('proj-2', 'tests');
    assert.ok(container.textContent.includes('npm run test:two'));

    // 5. ServerLogsTab resets, initializes project label, and re-fetches across projectId switches
    await renderFor('proj-1', 'logs');
    assert.ok(container.textContent.includes('one · relay.log'));
    assert.ok(container.textContent.includes('[info] proj-1 log'));
    await renderFor('proj-2', 'logs');
    assert.ok(container.textContent.includes('two · relay.log'));
    assert.ok(container.textContent.includes('[info] proj-2 log'));
    assert.ok(!container.textContent.includes('[info] proj-1 log'));
    assert.ok(fetchUrls.some((u) => u.includes('/api/logs?source=project&lines=250&projectId=proj-2')));
  });

  test('Global Settings › Notifications renders all 9 event toggles with defaults, gates on master switch, and persists via host.app.set', async () => {
    setWebAdapter(true);
    const setCalls: any[] = [];
    let currentPrefs: { startAtLogin: boolean; notify: boolean; notifyEvents?: Partial<NotificationEventPrefs> } = {
      startAtLogin: true,
      notify: true,
    };

    const bridge = createBridge({
      'host.theme.get': () => ({ theme: 'original' }),
      'host.app.get': () => currentPrefs,
      'host.app.set': (params) => {
        setCalls.push(params);
        if (typeof params.notify === 'boolean') {
          currentPrefs = { ...currentPrefs, notify: params.notify };
        }
        if (params.notifyEvents) {
          currentPrefs = {
            ...currentPrefs,
            notifyEvents: { ...currentPrefs.notifyEvents, ...params.notifyEvents },
          };
        }
        return { problem: null };
      },
    });

    await act(async () => {
      root.render(
        <ClockProvider>
          <GlobalSettingsSection
            bridge={bridge}
            health={sampleHealth}
            activeTab="notifications"
            onCopyHealth={noop}
            onClearHealth={noop}
          />
        </ClockProvider>,
      );
      await flushMicrotasks();
    });

    assert.equal(tabByLabel(container, 'Notifications').getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('Needs your attention'));
    assert.ok(container.textContent.includes('Progress & updates'));

    const switchFor = (label: string) => {
      const found = container.findAll((node) => node.getAttribute('role') === 'switch' && node.getAttribute('aria-label') === label)[0];
      assert.ok(found, `Expected switch "${label}" to exist`);
      return found;
    };

    assert.equal(switchFor('Notifications').getAttribute('aria-checked'), 'true');
    assert.equal(NOTIFICATION_EVENTS.length, 9);
    for (const ev of NOTIFICATION_EVENTS) {
      assert.ok(container.textContent.includes(ev.label), `Expected label "${ev.label}"`);
      assert.ok(container.textContent.includes(ev.description), `Expected description for "${ev.key}"`);
      assert.equal(
        switchFor(ev.label).getAttribute('aria-checked'),
        String(DEFAULT_NOTIFICATION_PREFS[ev.key]),
        `Default state for ${ev.key}`,
      );
    }

    // Individual event toggles persist immediately via host.app.set (notifyEvents)
    await act(async () => {
      click(switchFor('Slice completed'));
      await flushMicrotasks();
    });
    assert.equal(switchFor('Slice completed').getAttribute('aria-checked'), 'true');
    assert.deepEqual(setCalls.at(-1), { notifyEvents: { sliceCompleted: true } });

    await act(async () => {
      click(switchFor('Questions & decisions'));
      await flushMicrotasks();
    });
    assert.equal(switchFor('Questions & decisions').getAttribute('aria-checked'), 'false');
    assert.deepEqual(setCalls.at(-1), { notifyEvents: { questions: false } });

    // Turning off master Notifications switch disables/mutes groups and blocks per-event toggles
    await act(async () => {
      click(switchFor('Notifications'));
      await flushMicrotasks();
    });
    assert.equal(switchFor('Notifications').getAttribute('aria-checked'), 'false');
    assert.deepEqual(setCalls.at(-1), { notify: false });

    const disabledGroups = container.findAll((node) => node.getAttribute('aria-disabled') === 'true');
    assert.equal(disabledGroups.length, 2, 'both event groups are marked aria-disabled when master switch is off');
    assert.ok(disabledGroups.every((group) => group.style.opacity === '0.5'));
    assert.ok(disabledGroups.every((group) => group.getAttribute('inert') !== null), 'both event groups are inert when master switch is off');

    const callsWhileOff = setCalls.length;
    await act(async () => {
      click(switchFor('Lead finished replying'));
      await flushMicrotasks();
    });
    assert.equal(setCalls.length, callsWhileOff, 'clicking an event switch while master is off does not persist');
    assert.equal(switchFor('Lead finished replying').getAttribute('aria-checked'), 'false');

    // Re-enabling master switch restores event toggle interactivity
    await act(async () => {
      click(switchFor('Notifications'));
      await flushMicrotasks();
    });
    assert.equal(container.findAll((node) => node.getAttribute('aria-disabled') === 'true').length, 0);
    assert.equal(container.findAll((node) => node.getAttribute('inert') !== null).length, 0);
    await act(async () => {
      click(switchFor('Lead finished replying'));
      await flushMicrotasks();
    });
    assert.equal(switchFor('Lead finished replying').getAttribute('aria-checked'), 'true');
    assert.deepEqual(setCalls.at(-1), { notifyEvents: { leadReplied: true } });
  });

  test('Global Settings › Notifications shows Web Push controls, test notification feedback, local fallback, and save errors', async () => {
    setWebAdapter(true);
    const savedGlobals = {
      PushManager: (globalThis as any).PushManager,
      Notification: (globalThis as any).Notification,
      serviceWorker: Object.getOwnPropertyDescriptor(globalThis.navigator, 'serviceWorker'),
      atob: (globalThis as any).atob,
    };

    try {
      let currentSub: { endpoint: string; options?: { applicationServerKey: ArrayBuffer }; toJSON(): unknown; unsubscribe(): Promise<boolean> } | null = null;
      let permission: NotificationPermission = 'default';
      const localNotifications: { title: string; options: any }[] = [];
      let testEndpointResponse = { ok: true, status: 200, body: { ok: true, sent: 1, message: 'Sent test notification to 1 device.' } };
      const fetchCalls: { url: string; method?: string; headers?: Record<string, string> }[] = [];

      class FakeNotification {
        static get permission() {
          return permission;
        }
        static async requestPermission() {
          permission = 'granted';
          return permission;
        }
        constructor(title: string, options?: any) {
          localNotifications.push({ title, options });
        }
      }

      const appServerKey = Uint8Array.from([1, 2, 3, 4]).buffer;
      const fakeReg = {
        pushManager: {
          getSubscription: async () => currentSub,
          subscribe: async () => {
            currentSub = {
              endpoint: 'https://push.example/sub-1',
              options: { applicationServerKey: appServerKey },
              toJSON: () => ({ endpoint: 'https://push.example/sub-1', keys: { p256dh: 'k1', auth: 'a1' } }),
              unsubscribe: async () => {
                currentSub = null;
                return true;
              },
            };
            return currentSub;
          },
        },
      };

      (globalThis as any).window.PushManager = function PushManager() {};
      (globalThis as any).window.Notification = FakeNotification;
      (globalThis as any).PushManager = (globalThis as any).window.PushManager;
      (globalThis as any).Notification = FakeNotification;
      (globalThis as any).atob = (b64: string) => Buffer.from(b64, 'base64').toString('binary');
      Object.defineProperty(globalThis.navigator, 'serviceWorker', {
        configurable: true,
        value: {
          ready: Promise.resolve(fakeReg),
          getRegistration: async () => undefined,
        },
      });

      (globalThis as any).fetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
        fetchCalls.push({ url, method: init?.method, headers: init?.headers });
        if (url === '/api/push/key') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, publicKey: Buffer.from([1, 2, 3, 4]).toString('base64url') }),
          };
        }
        if (url === '/api/push/subscribe' || url === '/api/push/unsubscribe') {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (url === '/api/push/test') {
          return {
            ok: testEndpointResponse.ok,
            status: testEndpointResponse.status,
            json: async () => testEndpointResponse.body,
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };

      let shouldFailSave = false;
      const bridge = createBridge({
        'host.theme.get': () => ({ theme: 'original' }),
        'host.app.get': () => ({ startAtLogin: true, notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS } }),
        'host.app.set': () => (shouldFailSave ? { problem: 'Disk full: could not save settings.' } : { problem: null }),
      });

      await act(async () => {
        root.render(
          <ClockProvider>
            <GlobalSettingsSection
              bridge={bridge}
              health={sampleHealth}
              activeTab="notifications"
              onCopyHealth={noop}
              onClearHealth={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });

      const buttonByText = (text: string) => {
        const btn = container.findAll((node) => node.tagName === 'BUTTON' && node.textContent === text)[0];
        assert.ok(btn, `Expected button "${text}" to exist`);
        return btn;
      };

      // Initial unsubscribed state -> Enable on this device
      assert.ok(container.textContent.includes('Not enabled on this device yet'));
      await act(async () => {
        click(buttonByText('Enable on this device'));
        await flushMicrotasks();
      });
      assert.ok(container.textContent.includes('Push notifications enabled on this device.'));
      assert.ok(container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Disable on this device').length === 1);

      // Send test notification -> POST /api/push/test success feedback
      await act(async () => {
        click(buttonByText('Send test notification'));
        await flushMicrotasks();
      });
      const testCall = fetchCalls.find((c) => c.url === '/api/push/test');
      assert.ok(testCall, 'called /api/push/test');
      assert.equal(testCall.method, 'POST');
      assert.equal(testCall.headers?.['X-Relay-Action'], '1');
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'status')[0]?.textContent, 'Sent test notification to 1 device.');

      // Disable on this device
      await act(async () => {
        click(buttonByText('Disable on this device'));
        await flushMicrotasks();
      });
      assert.ok(container.textContent.includes('Push notifications disabled on this device.'));
      assert.ok(container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Enable on this device').length === 1);

      // When /api/push/test succeeds for another device while this browser is unsubscribed with permission granted -> also fires local browser notification
      testEndpointResponse = {
        ok: true,
        status: 200,
        body: { ok: true, sent: 1, message: 'Sent test notification to 1 device.' },
      };
      await act(async () => {
        click(buttonByText('Send test notification'));
        await flushMicrotasks();
      });
      assert.equal(localNotifications.length, 1);
      assert.equal(
        container.findAll((n) => n.getAttribute('role') === 'status')[0]?.textContent,
        'Sent test notification to 1 device. Also sent local browser notification.',
      );

      // When /api/push/test reports no subscribed devices and browser permission is granted -> local browser notification fallback
      testEndpointResponse = {
        ok: true,
        status: 200,
        body: { ok: false, sent: 0, message: 'No devices are subscribed to push notifications yet.' },
      };
      await act(async () => {
        click(buttonByText('Send test notification'));
        await flushMicrotasks();
      });
      assert.equal(localNotifications.length, 2);
      assert.equal(localNotifications[1].title, 'Relay · Test notification');
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'status')[0]?.textContent, 'Sent local browser test notification.');

      // When /api/push/test reports no subscribed devices and browser permission is NOT granted -> alert feedback
      permission = 'denied';
      await act(async () => {
        click(buttonByText('Send test notification'));
        await flushMicrotasks();
      });
      assert.equal(
        container.findAll((n) => n.getAttribute('role') === 'alert')[0]?.textContent,
        'No devices are subscribed to push notifications yet.',
      );

      // Failed host.app.set surfaces feedback and reverts toggle; subsequent clean save clears stale error banner
      shouldFailSave = true;
      const sliceSwitch = container.findAll((n) => n.getAttribute('role') === 'switch' && n.getAttribute('aria-label') === 'Slice completed')[0];
      await act(async () => {
        click(sliceSwitch);
        await flushMicrotasks();
      });
      assert.equal(
        container.findAll((n) => n.getAttribute('role') === 'alert')[0]?.textContent,
        'Disk full: could not save settings.',
      );
      assert.equal(sliceSwitch.getAttribute('aria-checked'), 'false');

      shouldFailSave = false;
      await act(async () => {
        click(sliceSwitch);
        await flushMicrotasks();
      });
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'alert').length, 0, 'clean save clears prior failure feedback');
      assert.equal(sliceSwitch.getAttribute('aria-checked'), 'true');
    } finally {
      (globalThis as any).PushManager = savedGlobals.PushManager;
      (globalThis as any).Notification = savedGlobals.Notification;
      (globalThis as any).atob = savedGlobals.atob;
      if (savedGlobals.serviceWorker) {
        Object.defineProperty(globalThis.navigator, 'serviceWorker', savedGlobals.serviceWorker);
      } else {
        delete (globalThis.navigator as any).serviceWorker;
      }
    }
  });

  test('Global Settings › Notifications in Electron remote shell (relayDesktop.notify) hides Web Push subscribe and fires desktop.notify; General surfaces Feedback', async () => {
    setWebAdapter(true);
    const savedDesktop = (globalThis as any).window.relayDesktop;
    const desktopPayloads: { title: string; body: string; url?: string }[] = [];
    let shouldFailSave = true;

    try {
      (globalThis as any).window.relayDesktop = {
        notify: (payload: { title: string; body: string; url?: string }) => {
          desktopPayloads.push(payload);
        },
      };
      (globalThis as any).fetch = async (url: string) => {
        if (url === '/api/push/test') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, sent: 1, message: 'Sent test notification to 1 device.' }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };

      const bridge = createBridge({
        'host.theme.get': () => ({ theme: 'original' }),
        'host.app.get': () => ({ startAtLogin: true, notify: true, notifyEvents: { ...DEFAULT_NOTIFICATION_PREFS } }),
        'host.app.set': () => (shouldFailSave ? { problem: 'Save failed on disk.' } : { problem: null }),
      });

      await act(async () => {
        root.render(
          <ClockProvider>
            <GlobalSettingsSection
              bridge={bridge}
              health={sampleHealth}
              activeTab="notifications"
              onCopyHealth={noop}
              onClearHealth={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });

      assert.ok(container.textContent.includes('This device'));
      assert.ok(container.textContent.includes('Desktop notifications are active on this device.'));
      assert.equal(container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Enable on this device').length, 0);

      const testBtn = container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Send test notification')[0];
      assert.ok(testBtn);
      await act(async () => {
        click(testBtn);
        await flushMicrotasks();
      });
      assert.equal(desktopPayloads.length, 1);
      assert.equal(desktopPayloads[0].title, 'Relay · Test notification');
      assert.equal(
        container.findAll((n) => n.getAttribute('role') === 'status')[0]?.textContent,
        'Sent test notification to 1 device. Also sent on this device.',
      );

      // General tab in Electron mode renders <Feedback> for startAtLogin errors and clears on subsequent clean save
      setElectronAdapter();
      await act(async () => {
        root.render(
          <ClockProvider>
            <GlobalSettingsSection
              bridge={bridge}
              health={sampleHealth}
              activeTab="general"
              onCopyHealth={noop}
              onClearHealth={noop}
            />
          </ClockProvider>,
        );
        await flushMicrotasks();
      });
      const loginSwitch = container.findAll((n) => n.getAttribute('role') === 'switch' && n.getAttribute('aria-label') === 'Start at log-in')[0];
      assert.ok(loginSwitch);
      await act(async () => {
        click(loginSwitch);
        await flushMicrotasks();
      });
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'alert')[0]?.textContent, 'Save failed on disk.');

      shouldFailSave = false;
      await act(async () => {
        click(loginSwitch);
        await flushMicrotasks();
      });
      assert.equal(container.findAll((n) => n.getAttribute('role') === 'alert').length, 0);
    } finally {
      (globalThis as any).window.relayDesktop = savedDesktop;
    }
  });
});
