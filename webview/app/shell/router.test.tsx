import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from 'react-router';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import { connect, type Bridge } from '../bridge';
import { buildCapabilities, registerHostAdapter } from '../hostAdapter';
import type * as IndexMod from '../index';
import type * as WebClientMod from '../webClient';
import { RelayRoot } from './Shell';
import { chatCacheOf } from '../chat/ChatView';

const noop = () => undefined;
const NOW = new Date(2026, 10, 20, 18, 0).getTime();

class FakeNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, { fn: (event: any) => void; capture: boolean }[]>();
  disabled = false;
  hidden = false;
  type = '';
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 400;
  selectionStart = 0;
  selectionEnd = 0;
  private _text = '';
  private _value = '';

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
  get value(): string {
    return this._value;
  }
  set value(next: string) {
    this._value = String(next ?? '');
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
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20 };
  }
  closest(): FakeNode | null {
    return null;
  }
  matches(): boolean {
    return false;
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
  querySelector(selector: string): FakeNode | null {
    return this.findAll((node) => {
      if (selector.startsWith('[aria-label="') && selector.endsWith('"]')) {
        return node.getAttribute('aria-label') === selector.slice(13, -2);
      }
      if (selector.startsWith('.')) {
        return node.className.split(/\s+/).includes(selector.slice(1));
      }
      return node.tagName.toLowerCase() === selector.toLowerCase();
    })[0] ?? null;
  }
}

class FakeDocument extends FakeNode {
  body: FakeNode;
  documentElement: FakeNode;
  activeElement: FakeNode | null = null;
  defaultView: any = null;
  title = 'Relay';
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
  getElementById(): FakeNode | null {
    return null;
  }
}

function installFakeDom(protocol = 'vscode-webview:') {
  const saved = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    Node: (globalThis as any).Node,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    getComputedStyle: (globalThis as any).getComputedStyle,
    ResizeObserver: (globalThis as any).ResizeObserver,
    fetch: (globalThis as any).fetch,
    sessionStorage: (globalThis as any).sessionStorage,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = new FakeDocument();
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
  const store = new Map<string, string>();
  const win: any = {
    document: doc,
    location: { protocol, pathname: '/', search: '', origin: 'http://localhost', assign: noop },
    history: { pushState: noop, replaceState: noop },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
    innerWidth: 1400,
    innerHeight: 900,
    Node: FakeNode,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false }),
    getSelection: () => null,
  };
  doc.defaultView = win;
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).sessionStorage = win.sessionStorage;
  (globalThis as any).Node = FakeNode;
  (globalThis as any).HTMLElement = FakeNode;
  (globalThis as any).HTMLIFrameElement = class {};
  (globalThis as any).getComputedStyle = win.getComputedStyle;
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (globalThis as any).requestAnimationFrame = raf;
  (globalThis as any).cancelAnimationFrame = caf;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).fetch = async (url?: string) => ({
    ok: true,
    status: 200,
    json: async () =>
      url?.includes('/api/preview/status')
        ? { ok: true, previewHost: null, activeProjectId: null, projects: [] }
        : { ok: true, lines: [], files: [], totalBytes: 0, engines: [], coldBackups: [], cliHealth: [] },
  });

  return {
    doc,
    win,
    restore() {
      for (const timer of rafTimers.values()) {
        clearTimeout(timer);
      }
      rafTimers.clear();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete (globalThis as any)[key];
        } else {
          (globalThis as any)[key] = value;
        }
      }
    },
  };
}

function click(node: FakeNode) {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
}

function setTextareaValue(textarea: FakeNode, text: string) {
  const protoDescriptor = Object.getOwnPropertyDescriptor(FakeNode.prototype, 'value');
  if (protoDescriptor?.set) {
    protoDescriptor.set.call(textarea, text);
  } else {
    textarea.value = text;
  }
  textarea.selectionStart = text.length;
  textarea.selectionEnd = text.length;
  textarea.dispatchEvent({ type: 'input', bubbles: true });
}

const flushMicrotasks = async (rounds = 4) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

function makeSlice(file: string, title: string, extra: Partial<PlanSlice> = {}): PlanSlice {
  return {
    specPath: `.relay/milestones/M5/${file}`,
    specFile: file,
    title,
    hasSpec: true,
    step: 1,
    needs: [],
    unlocks: [],
    status: 'agreed',
    checked: false,
    blockedOn: [],
    acceptance: { total: 2 },
    report: null,
    landing: null,
    noTests: false,
    runId: null,
    sessionId: null,
    line: 'Plan · ready to build',
    ...extra,
  };
}

function makePlan(): Plan {
  const s1 = makeSlice('01-routes.md', 'Router URLs');
  const s2 = makeSlice('02-tabs.md', 'Split Settings');
  const milestone: PlanMilestone = {
    id: 'M5',
    tag: 'M5',
    title: 'Web Navigation',
    status: 'In progress',
    tone: 'working',
    hint: '',
    summary: [],
    roadmapPath: '.relay/milestones/M5/roadmap.md',
    total: 2,
    done: 0,
    canPlan: false,
    ready: [s1.specPath, s2.specPath],
    serial: false,
    next: null,
    planning: null,
    slices: [s1, s2],
    record: { branch: 'milestone/M5', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null },
  };
  return {
    title: 'Demo Roadmap',
    hasRoadmap: true,
    hasProject: true,
    planning: null,
    parallel: true,
    limit: 3,
    check: 'npm test',
    news: [],
    recent: [],
    problems: [],
    total: 2,
    done: 0,
    milestones: [milestone],
    core: { on: true, main: 'main', baseline: null, need: null, outside: [] },
  };
}

function createShellBridge(opts: { projectId?: string; drafts?: Record<string, string>; dashboard?: unknown; fileHistory?: unknown[]; /** Lead's chat holds a reply that touched milestone M5 (a link under it). */ reply?: boolean; onHost?: (name: HostRequestName, params: unknown) => void } = {}) {
  const serverDrafts = new Map<string, string>(Object.entries(opts.drafts ?? {}));
  const samplePlan = makePlan();
  if (opts.dashboard) {
    samplePlan.milestones[0].slices[0] = {
      ...samplePlan.milestones[0].slices[0],
      status: 'building',
      runId: 'run-q',
      chatId: 'chat-q',
      record: { state: 'building', runId: 'run-q', reason: null, branch: null, baseBranch: null, worktree: null, mergeCommit: null, mergedAt: null, startedAt: NOW, attempts: 1 } as never,
    };
  }
  const projectsPayload = {
    shown: opts.projectId ?? 'proj-1',
    project: opts.projectId ?? 'proj-1',
    projects: [
      { id: 'proj-1', name: 'Demo', root: '/work/demo', up: true, needs: 0, working: 0, problem: null },
      { id: 'proj-2', name: 'Second', root: '/work/second', up: true, needs: 0, working: 0, problem: null },
    ],
  };

  const viewSnapshots: Record<string, unknown> = {
    plan: samplePlan,
    dashboard: opts.dashboard ?? { needsYou: [], yourTurn: [], now: [], recent: [], usage: [] },
    ...(opts.fileHistory ? { 'fileHistory:src/index.ts': opts.fileHistory } : {}),
    proposals: [],
    sessions: [
      { id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r-1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/work/demo', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null, project: true },
    ],
    projectChat: { sessionId: 'lead-1', agent: 'Lead', problem: null },
    adding: null,
    team: {
      runners: ['Claude Code'],
      topics: [],
      agents: [
        { name: 'Lead', description: 'Coordinator', icon: null, effort: null, mode: null, tier: 'deep', handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: 'auto', isDefault: true, nativeSubagents: true, source: 'builtin', canReset: false, checks: [] },
        { name: 'Coder', description: 'Builder', icon: null, effort: null, mode: null, tier: 'standard', handoffs: [], knowledge: [], maxRounds: 3, readOnly: false, access: 'auto', isDefault: false, nativeSubagents: true, source: 'builtin', canReset: false, checks: [] },
      ],
      catalog: {},
    },
    subs: [{ name: 'Claude Code', runnerKind: 'claude', command: 'npx', args: [], limits: [], signedIn: true, status: 'ok' }],
    knowledge: { topics: [{ name: 'architecture', title: 'Architecture', scope: 'project', files: [], owners: [], agents: [], upkeep: null, given: [] }] },
    git: { branch: 'main', main: 'main', ahead: 0, behind: 0, dirty: [], commits: [] },
    health: { now: [], earlier: [], checkedAt: NOW, file: null },
    productServices: [],
    product: { recipe: { start: 'npm start', stop: 'pkill node', url: 'http://127.0.0.1:3000' }, problem: null, targets: [], backups: [], run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false } },
  };

  const bridge: Bridge = {
    remembered: undefined,
    resetEpoch: 0,
    request: async (name: string, params: any) => {
      if (name === 'session.transcript') {
        const sid = String(params?.sessionId ?? 'lead-1');
        return {
          ok: true,
          value: {
            session: { id: sid, agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r-1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/work/demo', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null },
            turns: opts.reply ? [{ id: 't1', sessionId: sid, ordinal: 1, source: 'user', state: 'ended', stopReason: null, createdAt: NOW, startedAt: NOW, endedAt: NOW, treeBefore: null, treeAfter: null }] : [],
            items: opts.reply
              ? [
                  { kind: 'user_message', payload: { text: 'plan M5' } },
                  { kind: 'assistant_message', payload: { text: 'M5 is planned.' } },
                  { kind: 'notice', payload: { noticeKind: 'touched', touched: [{ kind: 'milestone', id: 'M5' }] } },
                ].map((one, at) => ({ sessionId: sid, itemId: `i${at + 1}`, turnId: 't1', ordinal: at + 1, revision: 1, hidden: false, createdAt: NOW, updatedAt: NOW, ...one }))
              : [],
            draft: serverDrafts.get(sid) ?? '',
            nextBefore: null,
          },
        } as never;
      }
      if (name === 'session.setDraft') {
        serverDrafts.set(String(params?.sessionId), String(params?.text ?? ''));
        return { ok: true, value: {} } as never;
      }
      if (name === 'session.workers') {
        return { ok: true, value: [] } as never;
      }
      if (name === 'session.work') {
        return {
          ok: true,
          value: {
            sessionId: String(params?.sessionId ?? 'lead-1'),
            title: 'Lead',
            runId: null,
            active: false,
            root: { sessionId: String(params?.sessionId ?? 'lead-1'), agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] },
            loops: [],
            updatedAt: NOW,
            stage: 'your_turn',
            why: '',
            asks: false,
            asking: [],
            startedAt: NOW,
            endedAt: null,
          },
        } as never;
      }
      if (name === 'agents.list') {
        return { ok: true, value: [{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }] } as never;
      }
      return { ok: true, value: {} } as never;
    },
    host: async (name: HostRequestName, params: unknown) => {
      opts.onHost?.(name, params);
      if (name === 'host.said.get') {
        return { ok: true, value: { messages: [] } } as never;
      }
      if (name === 'host.setup.get') {
        return { ok: true, value: { root: '/work/demo', open: false, openedAt: 0, hidden: false, items: [] } } as never;
      }
      if (name === 'host.run.get') {
        return { ok: true, value: { recipe: { start: 'npm start', stop: 'pkill node', url: 'http://127.0.0.1:3000' }, problem: null, targets: [], backups: [], run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false } } } as never;
      }
      if (name === 'host.app.get') {
        return { ok: true, value: { startAtLogin: true, notify: true, newCore: true } } as never;
      }
      if (name === 'host.theme.get') {
        return { ok: true, value: { theme: 'original' } } as never;
      }
      if (name === 'host.release.settings') {
        return { ok: true, value: { byItself: false, pullRequests: false, recipe: null, proved: '', saved: null, suggestion: null } } as never;
      }
      if (name === 'host.tests.get') {
        return { ok: true, value: { last: null, budgetMinutes: 3, command: 'npm test', over: false } } as never;
      }
      if (name === 'host.team.get') {
        return {
          ok: true,
          value: {
            runners: ['Claude Code'],
            agents: [
              { name: 'Lead' },
              { name: 'Coder' },
            ],
            catalog: {},
          },
        } as never;
      }
      if (name === 'host.team.read') {
        return {
          ok: true,
          value: {
            edit: {
              name: 'Lead',
              own: { agent: 'Claude Code', model: 'fable' },
              effective: { agent: 'Claude Code', model: 'fable' },
              instructions: 'Lead instructions.',
              source: 'builtin',
            },
          },
        } as never;
      }
      if (name === 'host.window.get') {
        return { ok: true, value: {} } as never;
      }
      if (name === 'host.viewer.inRelay') {
        const reqPath = (params as { path?: string } | undefined)?.path ?? 'src/index.ts';
        return { ok: true, value: { file: reqPath, src: 'file:///work/demo/' + reqPath, pdfWorker: '' } } as never;
      }
      return { ok: true, value: {} } as never;
    },
    peekView: (view: string) => viewSnapshots[view],
    watchView: (view: string, listener: (value: unknown) => void) => {
      if (view !== 'none' && view in viewSnapshots) {
        listener(viewSnapshots[view]);
      }
      return noop;
    },
    layer: () => ({ settle: noop }),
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
    answer: noop,
    slow: noop,
    wantModels: noop,
    failed: noop,
    showing: noop,
  };

  return { bridge, projectsPayload, serverDrafts };
}

suite('React Router environment selection (index.tsx)', () => {
  let dom: ReturnType<typeof installFakeDom>;

  setup(() => {
    dom = installFakeDom('http:');
  });

  teardown(() => {
    registerHostAdapter(null);
    dom.restore();
  });

  test('uses BrowserRouter on http/https in web/Electron and MemoryRouter in VS Code and plain Node', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { shouldUseBrowserRouter } = require('../index') as typeof IndexMod;
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    assert.equal(shouldUseBrowserRouter(), true);

    registerHostAdapter({ kind: 'electron', platformLabel: 'this Mac', capabilities: buildCapabilities('electron'), isStandaloneApp: true });
    assert.equal(shouldUseBrowserRouter(), true);

    dom.win.location.protocol = 'https:';
    assert.equal(shouldUseBrowserRouter(), true);

    // VS Code always uses MemoryRouter regardless of protocol
    registerHostAdapter({ kind: 'vscode', platformLabel: 'this Mac', capabilities: buildCapabilities('vscode'), isStandaloneApp: false });
    assert.equal(shouldUseBrowserRouter(), false);

    dom.win.location.protocol = 'vscode-webview:';
    registerHostAdapter({ kind: 'electron', platformLabel: 'this Mac', capabilities: buildCapabilities('electron'), isStandaloneApp: true });
    assert.equal(shouldUseBrowserRouter(), false);

    // Plain Node (no window) uses MemoryRouter
    const savedWin = (globalThis as any).window;
    (globalThis as any).window = undefined;
    assert.equal(shouldUseBrowserRouter(), false);
    (globalThis as any).window = savedWin;

    // index.tsx mounts root inside AppRouter
    const indexSrc = fs.readFileSync(path.resolve(__dirname, '../../../../../webview/app/index.tsx'), 'utf8');
    assert.match(indexSrc, /<AppRouter initialEntries=\{initialEntries\}>/);
  });

  test('AppRouter wraps children in MemoryRouter when not http/https', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { AppRouter } = require('../index') as typeof IndexMod;
    registerHostAdapter({ kind: 'vscode', platformLabel: 'this Mac', capabilities: buildCapabilities('vscode'), isStandaloneApp: false });
    const container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    const root = createRoot(container as unknown as Element);

    function Probe() {
      const loc = useLocation();
      return <div data-path={loc.pathname}>{loc.pathname}</div>;
    }

    await act(async () => {
      root.render(
        <AppRouter initialEntries={['/p/proj-1/board']}>
          <Probe />
        </AppRouter>,
      );
      await flushMicrotasks();
    });
    assert.equal(container.textContent, '/p/proj-1/board');
    await act(async () => {
      root.unmount();
    });
  });
});

suite('Shell React Router navigation, rail reorganization, drawers, and fallbacks', () => {
  let dom: ReturnType<typeof installFakeDom>;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    dom = installFakeDom('vscode-webview:');
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    registerHostAdapter({ kind: 'web', platformLabel: 'this server', capabilities: buildCapabilities('web'), isStandaloneApp: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(container as unknown as Element);
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    delete dom.win.relayApp;
    registerHostAdapter(null);
    dom.restore();
  });

  function installProjects(payload: unknown) {
    dom.win.relayApp = {
      projects: {
        get: () => payload,
        on: () => noop,
        switchTo: undefined,
        add: noop,
        line: () => ({ postMessage: noop, onMessage: noop, getState: () => null, setState: noop }),
      },
    };
  }

  function createProbe(ref: { current: { path: string; type: string; back(): void; forward(): void; go(url: string): void } | null }) {
    return function RouterProbe() {
      const loc = useLocation();
      const navType = useNavigationType();
      const nav = useNavigate();
      ref.current = {
        path: `${loc.pathname}${loc.search}`,
        type: navType,
        back: () => nav(-1),
        forward: () => nav(1),
        go: (url: string) => nav(url),
      };
      return null;
    };
  }

  const railButtonsIn = (group: 'project' | 'global') => {
    const groupNode = container.findAll((node) => node.getAttribute('data-rail-group') === group)[0];
    assert.ok(groupNode, `Expected [data-rail-group="${group}"]`);
    return groupNode.findAll((node) => node.tagName === 'BUTTON' && node.className.includes('rl-rb'));
  };

  const railButtonByLabel = (label: string) => {
    const found = container.findAll((node) => node.tagName === 'BUTTON' && node.className.includes('rl-rb') && node.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent === label)[0];
    assert.ok(found, `Expected rail button "${label}"`);
    return found;
  };

  test('reorganizes top project rail vs bottom global rail, updates icons, and preserves last active project for one-click return', async () => {
    const { bridge, projectsPayload } = createShellBridge();
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });

    const topLabels = railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent);
    const bottomLabels = railButtonsIn('global').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent);
    assert.deepEqual(topLabels, ['Lead', 'App Preview', 'Roadmap', 'Knowledge', 'Git', 'Project Settings']);
    assert.deepEqual(bottomLabels, ['Agents', 'Subscriptions', 'Terminal', 'Efficiency', 'Settings']);
    assert.equal(railButtonByLabel('Lead').getAttribute('aria-current'), 'page');
    assert.equal(dom.doc.title, 'Lead · Demo · Relay');

    // Every rail button has an SVG icon and Lead / App Preview / Project Settings / Settings are distinct
    const iconSvg = (label: string) => railButtonByLabel(label).findAll((n) => n.tagName === 'SVG')[0]?.childNodes.length ?? 0;
    assert.ok(iconSvg('Lead') > 0 && iconSvg('App Preview') > 0 && iconSvg('Project Settings') > 0 && iconSvg('Settings') > 0);

    // Navigate to global Agents (/agents): top rail preserves proj-1 sections for one-click return
    await act(async () => {
      click(railButtonByLabel('Agents'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/agents');
    assert.equal(railButtonByLabel('Agents').getAttribute('aria-current'), 'page');
    assert.equal(railButtonByLabel('Lead').getAttribute('aria-current'), null);
    assert.deepEqual(
      railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent),
      ['Lead', 'App Preview', 'Roadmap', 'Knowledge', 'Git', 'Project Settings'],
    );
    assert.equal(dom.doc.title, 'Agents · Relay');

    // One-click return to Lead goes back to /p/proj-1
    await act(async () => {
      click(railButtonByLabel('Lead'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(railButtonByLabel('Lead').getAttribute('aria-current'), 'page');

    // In /all, top rail shows Home
    await act(async () => {
      probe.current.go('/all');
      await flushMicrotasks();
    });
    assert.deepEqual(
      railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent),
      ['Home'],
    );
    assert.equal(dom.doc.title, 'All Projects · Relay');
  });

  test('push vs replace history: Settings tabs and drawers push, in-drawer sub-tabs replace, and Back closes drawers first', async () => {
    const { bridge, projectsPayload } = createShellBridge();
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });

    // 1. Navigate to Project Settings (PUSH) and switch tabs General -> Approvals (PUSH)
    await act(async () => {
      click(railButtonByLabel('Project Settings'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/settings/general');
    assert.equal(probe.current.type, 'PUSH');

    const approvalsTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Approvals')[0];
    assert.ok(approvalsTab, 'Approvals tab present');
    await act(async () => {
      click(approvalsTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/settings/approvals');
    assert.equal(probe.current.type, 'PUSH');

    // 2. Navigate to the Roadmap, then its Board tab (PUSH), and open a slice drawer (PUSH)
    await act(async () => {
      click(railButtonByLabel('Roadmap'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');
    const boardTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Board')[0];
    assert.ok(boardTab, 'the Roadmap page has its Board tab');
    await act(async () => {
      click(boardTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board');
    assert.equal(probe.current.type, 'PUSH');

    const sliceCard = container.findAll((n) => n.className.includes('k-bcard') && n.textContent.includes('Router URLs'))[0];
    assert.ok(sliceCard, 'Board slice card rendered');
    await act(async () => {
      click(sliceCard);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board?slice=.relay%2Fmilestones%2FM5%2F01-routes.md');
    assert.equal(probe.current.type, 'PUSH');
    assert.equal(dom.doc.title, '01-routes.md · Board · Demo · Relay');

    // 3. Switch sub-tab inside slice drawer Overview -> Steps (REPLACE)
    const stepsTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Steps')[0];
    assert.ok(stepsTab, 'Steps tab inside slice drawer');
    await act(async () => {
      click(stepsTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board?slice=.relay%2Fmilestones%2FM5%2F01-routes.md&tab=steps');
    assert.equal(probe.current.type, 'REPLACE');

    // 4. Browser Back closes the drawer first (stepping directly back to /p/proj-1/board, NOT ?slice=...&tab=overview),
    // then steps back through the Roadmap's Milestones tab and Settings tabs Approvals -> General -> Lead
    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board');
    assert.equal(container.findAll((n) => n.className.includes('k-slide')).length, 0, 'Slice drawer closed on Back');

    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');

    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/settings/approvals');

    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/settings/general');

    // 5. Global Settings tabs also push (including Notifications)
    await act(async () => {
      click(railButtonByLabel('Settings'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/settings/general');
    assert.equal(probe.current.type, 'PUSH');

    const notificationsTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Notifications')[0];
    assert.ok(notificationsTab, 'Notifications tab present in Global Settings');
    await act(async () => {
      click(notificationsTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/settings/notifications');
    assert.equal(probe.current.type, 'PUSH');
    assert.equal(dom.doc.title, 'Notifications · Settings · Relay');
    assert.ok(container.textContent.includes('Needs your attention'));
    assert.ok(container.textContent.includes('Progress & updates'));

    const healthTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'Health')[0];
    await act(async () => {
      click(healthTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/settings/health');
    assert.equal(probe.current.type, 'PUSH');
  });

  test('deep links open exact views, invalid/deleted IDs fall back via replace, and unsent chat drafts survive Back/Forward', async () => {
    const { bridge, projectsPayload } = createShellBridge();
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    // Deep link to App Preview > How it runs
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1/preview/how']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/preview/how');
    assert.equal(dom.doc.title, 'How It Runs · App Preview · Demo · Relay');
    const howTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent === 'How it runs')[0];
    assert.equal(howTab?.getAttribute('aria-selected'), 'true');
    assert.ok(container.textContent.includes('npm start'));

    // Invalid project ID falls back via replace to first valid project
    await act(async () => {
      probe.current.go('/p/deleted-proj/board');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(probe.current.type, 'REPLACE');

    // Deleted slice drawer falls back via replace to base route without drawer
    await act(async () => {
      probe.current.go('/p/proj-1/board?slice=.relay%2Fmilestones%2FM5%2F99-gone.md');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/board');
    assert.equal(probe.current.type, 'REPLACE');

    // An old `?milestone=` link, on any project page, becomes the Roadmap at that milestone via replace (no drawer)
    await act(async () => {
      probe.current.go('/p/proj-1/git?milestone=M5');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap/M5');
    assert.equal(probe.current.type, 'REPLACE');
    assert.equal(container.findAll((n) => n.getAttribute('role') === 'dialog' && n.getAttribute('aria-label') === 'Milestone')[0], undefined, 'no milestone drawer');

    // A milestone no longer in the plan shows the default one, via replace
    await act(async () => {
      probe.current.go('/p/proj-1/roadmap/M99');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');
    assert.equal(probe.current.type, 'REPLACE');

    // The Lead strip's milestone opens it on the Roadmap
    await act(async () => {
      probe.current.go('/p/proj-1');
      await flushMicrotasks();
    });
    const moreOnLead = container.findAll((n) => n.className === 'k-disc' && n.textContent.includes('Open more'))[0];
    assert.ok(moreOnLead, 'the Lead strip has Open more…');
    await act(async () => {
      click(moreOnLead);
      await flushMicrotasks();
    });
    const stripMilestone = container.findAll((n) => n.className === 'k-st-ms')[0];
    assert.ok(stripMilestone, 'the Lead strip lists M5');
    await act(async () => {
      click(stripMilestone);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap/M5');
    assert.equal(probe.current.type, 'PUSH');

    // Missing agent falls back via replace to /agents
    await act(async () => {
      probe.current.go('/agents/GhostAgent');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/agents');
    assert.equal(probe.current.type, 'REPLACE');

    // Navigate to Lead (/p/proj-1), type an unsent draft, navigate to Roadmap, and hit Back -> draft is preserved
    await act(async () => {
      click(railButtonByLabel('Lead'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    const composer = container.querySelector('[aria-label="Message"]');
    assert.ok(composer, 'Lead composer mounted');
    await act(async () => {
      setTextareaValue(composer, 'Unsent Lead draft across navigation');
    });
    assert.equal(composer.value, 'Unsent Lead draft across navigation');
    assert.equal(chatCacheOf(bridge).drafts.get('lead-1'), 'Unsent Lead draft across navigation', 'draft cached on type');

    await act(async () => {
      click(railButtonByLabel('Roadmap'));
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');

    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    const restored = container.querySelector('[aria-label="Message"]');
    assert.ok(restored, 'Lead composer re-mounted after Back');
    assert.equal(restored.value, 'Unsent Lead draft across navigation');

    await act(async () => {
      probe.current.forward();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap');
  });

  test('lastScope persists proj-2 and all sentinel across /agents refresh and deleted-project fallback calls switchTo', async () => {
    const { bridge, projectsPayload } = createShellBridge();
    const switchCalls: Array<[string, string | undefined, { history?: boolean; replace?: boolean } | undefined]> = [];
    dom.win.relayApp = {
      projects: {
        get: () => projectsPayload,
        on: () => noop,
        switchTo: (to: string, open?: string, opts?: { history?: boolean; replace?: boolean }) => {
          switchCalls.push([to, open, opts]);
        },
        add: noop,
        line: () => ({ postMessage: noop, onMessage: noop, getState: () => null, setState: noop }),
      },
    };
    dom.win.sessionStorage.setItem('relay.lastProjectId', 'proj-2');
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    // Refreshing /agents with server fallback projectId="proj-1" restores proj-2 from sessionStorage
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/agents']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });
    assert.deepEqual(
      railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent),
      ['Lead', 'App Preview', 'Roadmap', 'Knowledge', 'Git', 'Project Settings'],
    );
    assert.equal(container.findAll((n) => n.className.includes('rl-switch-name') || n.textContent.includes('Second')).length > 0, true);

    // Visiting /all persists 'all' sentinel so moving to /agents stays inAllMode instead of resurrecting props.projectId
    await act(async () => {
      probe.current.go('/all');
      await flushMicrotasks();
    });
    assert.equal(dom.win.sessionStorage.getItem('relay.lastProjectId'), 'all');
    await act(async () => {
      probe.current.go('/agents');
      await flushMicrotasks();
    });
    assert.deepEqual(
      railButtonsIn('project').map((b) => b.findAll((c) => c.className === 'rl-rb-l')[0]?.textContent),
      ['Home'],
    );

    // Invalid project ID fallback calls switchTo with { history: false } and replaces route to first valid project
    await act(async () => {
      probe.current.go('/p/deleted-proj/board');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(probe.current.type, 'REPLACE');
    assert.ok(switchCalls.some(([to, , opts]) => to === 'proj-1' && opts?.history === false));
  });

  test('a reply link to a milestone opens it on the Roadmap, not in a drawer', async () => {
    const { bridge, projectsPayload } = createShellBridge({ reply: true });
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
      await flushMicrotasks();
    });
    const link = container.findAll((n) => n.tagName === 'A' && n.className.includes('c-chip') && n.textContent.includes('Web Navigation'))[0];
    assert.ok(link, 'the reply has a link to the milestone');
    await act(async () => {
      click(link);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1/roadmap/M5');
    assert.equal(probe.current.type, 'PUSH');
    assert.equal(container.findAll((n) => n.getAttribute('role') === 'dialog').length, 0, 'no drawer');
  });

  test('Needs you question cards open ?need= drawer with single SlideOver and close on Browser Back; FileModal tab syncs ?file=&tab=history via replace', async () => {
    const dashboard = {
      needsYou: [
        {
          kind: 'answer',
          text: 'Pick approach?',
          question: 'Pick approach for routing?',
          own: true,
          agent: 'Lead',
          sessionId: 'chat-q',
          chatId: 'chat-q',
          runId: 'run-q',
          questionId: 'q1',
          gateId: null,
          at: NOW - 60_000,
          options: [{ id: 'a', label: 'Option A' }],
        },
      ],
      yourTurn: [],
      now: [],
      recent: [],
      usage: [],
    };
    const { bridge, projectsPayload } = createShellBridge({
      dashboard,
      fileHistory: [{ at: NOW - 30_000, who: 'Coder', slice: '.relay/milestones/M5/01-routes.md', why: 'Updated routes' }],
    });
    installProjects(projectsPayload);
    const probe: { current: any } = { current: null };
    const Probe = createProbe(probe);

    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/proj-1']}>
          <Probe />
          <RelayRoot bridge={bridge} projectId="proj-1" />
        </MemoryRouter>,
      );
      await flushMicrotasks();
    });

    // Click the Needs-you row in Lead's context strip -> pushes ?need=slice:... and mounts single SlideOver (<QuestionDrawer>)
    const side = container.findAll((n) => n.className.split(/\s+/).includes('k-side'))[0];
    const qCard = side?.findAll((n) => n.tagName === 'BUTTON' && n.className.split(/\s+/).includes('k-st-row'))[0];
    assert.ok(qCard, 'Question card rendered');
    await act(async () => {
      click(qCard);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1?need=slice%3A.relay%2Fmilestones%2FM5%2F01-routes.md');
    assert.equal(probe.current.type, 'PUSH');
    assert.equal(container.findAll((n) => n.className.split(/\s+/).includes('k-slide')).length, 1, 'Exactly one SlideOver open');
    assert.ok(container.textContent.includes('Pick approach for routing?'));

    // Browser Back closes QuestionDrawer first
    await act(async () => {
      probe.current.back();
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(container.findAll((n) => n.className.split(/\s+/).includes('k-slide')).length, 0);

    // Invalid ?need= strips cleanly via replace
    await act(async () => {
      probe.current.go('/p/proj-1?need=slice%3A.relay%2Fmilestones%2FM5%2Fmissing.md');
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1');
    assert.equal(probe.current.type, 'REPLACE');

    // FileModal switching The file -> History updates ?file=...&tab=history via replace
    await act(async () => {
      probe.current.go('/p/proj-1?file=src%2Findex.ts');
      await flushMicrotasks();
    });
    const historyTab = container.findAll((n) => n.getAttribute('role') === 'tab' && n.textContent.startsWith('History'))[0];
    assert.ok(historyTab, 'FileModal History tab rendered');
    await act(async () => {
      click(historyTab);
      await flushMicrotasks();
    });
    assert.equal(probe.current.path, '/p/proj-1?file=src%2Findex.ts&tab=history');
    assert.equal(probe.current.type, 'REPLACE');
  });

  test('CockpitHost + AppRouter (http:) keeps bridge resetEpoch, RelayRoot mount, and unsent drafts across intra-project popstate and only resets on project change', async () => {
    const savedLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const savedHist = Object.getOwnPropertyDescriptor(globalThis, 'history');
    const savedWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const sentFrames: Array<Record<string, unknown>> = [];
    const sockets: any[] = [];
    const entries: Array<{ state: unknown; url: string }> = [{ state: { idx: 0 }, url: '/p/proj-1' }];
    let histIdx = 0;

    const syncLocationFrom = (url: string) => {
      const parsed = new URL(url, 'http://localhost');
      dom.win.location.pathname = parsed.pathname;
      dom.win.location.search = parsed.search;
    };

    dom.win.location.protocol = 'http:';
    syncLocationFrom('/p/proj-1');
    dom.win.location.assign = noop;
    dom.win.location.reload = noop;
    dom.win.navigator = {};
    dom.win.localStorage = { getItem: () => null, setItem: noop, removeItem: noop };
    const docRoot = dom.doc.documentElement;
    docRoot.dataset.relayWeb = '1';
    dom.win.history = {
      get state() {
        return entries[histIdx]?.state ?? null;
      },
      pushState(state: unknown, _title: string, url?: string) {
        if (url) {
          entries.splice(histIdx + 1);
          entries.push({ state, url });
          histIdx = entries.length - 1;
          syncLocationFrom(url);
        }
      },
      replaceState(state: unknown, _title: string, url?: string) {
        entries[histIdx] = { state, url: url ?? entries[histIdx].url };
        if (url) {
          syncLocationFrom(url);
        }
      },
      go(delta: number) {
        const nextIdx = histIdx + delta;
        if (nextIdx >= 0 && nextIdx < entries.length) {
          histIdx = nextIdx;
          syncLocationFrom(entries[histIdx].url);
          dom.doc.dispatchEvent({ type: 'popstate', state: entries[histIdx].state });
        }
      },
    };
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        sockets.push(this);
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({
            data: JSON.stringify({
              ch: 'projects',
              value: {
                shown: 'proj-1',
                project: 'proj-1',
                projects: [
                  { id: 'proj-1', name: 'Demo', root: '/work/demo', up: true, needs: 0, working: 0, problem: null },
                  { id: 'proj-2', name: 'Second', root: '/work/second', up: true, needs: 0, working: 0, problem: null },
                ],
              },
            }),
          });
        });
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        sentFrames.push(msg);
        if (msg.ch === 'main' && msg.data && typeof msg.data === 'object') {
          const inner = msg.data as { type?: string; id?: number; name?: string; params?: { sessionId?: string } };
          if (inner.type === 'request' && typeof inner.id === 'number') {
            const reply = (value: unknown) =>
              queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ ch: 'main', data: { type: 'response', id: inner.id, response: { ok: true, value } } }) }));
            if (inner.name === 'session.transcript') {
              reply({ session: { id: inner.params?.sessionId ?? 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r-1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/work/demo', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null }, turns: [], items: [], draft: '', nextBefore: null });
            } else if (inner.name === 'session.workers') {
              reply([]);
            } else if (inner.name === 'session.work') {
              reply({ sessionId: 'lead-1', title: 'Lead', runId: null, active: false, root: { sessionId: 'lead-1', agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] }, loops: [], updatedAt: NOW, stage: 'your_turn', why: '', asks: false, asking: [], startedAt: NOW, endedAt: null });
            } else if (inner.name === 'host.setup.get') {
              reply({ root: '/work/demo', open: false, openedAt: 0, hidden: false, items: [] });
            } else if (inner.name === 'host.run.get') {
              reply({ recipe: null, problem: null, targets: [], backups: [], run: { target: 'main', state: 'stopped', url: null, reason: null, copied: false } });
            } else if (inner.name === 'host.team.get') {
              reply({ runners: ['Claude Code'], agents: [{ name: 'Lead' }], catalog: {} });
            } else if (inner.name === 'agents.list') {
              reply([{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }]);
            } else {
              reply({});
            }
          }
        }
      }
      close() {}
    }

    Object.defineProperty(globalThis, 'location', { value: dom.win.location, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'history', { value: dom.win.history, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', { value: dom.win.navigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: dom.win.localStorage, configurable: true, writable: true });
    registerHostAdapter(null);

    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { installWebClient } = require('../webClient') as typeof WebClientMod;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { AppRouter, CockpitHost } = require('../index') as typeof IndexMod;

      assert.equal(installWebClient({ projectId: 'proj-1', everyProject: false }), true);
      const bridge = connect();

      const sock = sockets[0];
      await act(async () => {
        root.render(
          <AppRouter>
            <CockpitHost bridge={bridge} popped={false} initial={{ projectId: 'proj-1', everyProject: false }} />
          </AppRouter>,
        );
        await flushMicrotasks(8);
      });

      // Push initial watched project snapshots over fake WebSocket
      await act(async () => {
        const emitView = (view: string, value: unknown) =>
          sock.onmessage?.({ data: JSON.stringify({ ch: 'main', data: { type: 'view', view, version: 1, value } }) });
        emitView('plan', makePlan());
        emitView('dashboard', { needsYou: [], yourTurn: [], now: [], recent: [], usage: [] });
        emitView('proposals', []);
        emitView('sessions', [{ id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r-1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/work/demo', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null, project: true }]);
        emitView('projectChat', { sessionId: 'lead-1', agent: 'Lead', problem: null });
        emitView('adding', null);
        await flushMicrotasks(8);
      });

      const composer = container.querySelector('[aria-label="Message"]');
      assert.ok(composer, 'Lead composer mounted inside CockpitHost + BrowserRouter');
      await act(async () => {
        setTextareaValue(composer, 'BrowserRouter intra-project draft');
      });

      const resetCallsBefore = sentFrames.filter((f) => f.ch === 'projects:switch').length;
      const epochBefore = bridge.resetEpoch ?? 0;
      const hostWindowGetCount = () =>
        sentFrames.filter(
          (f) => f.ch === 'main' && typeof f.data === 'object' && f.data !== null && (f.data as { name?: string }).name === 'host.window.get',
        ).length;
      const windowGetsBefore = hostWindowGetCount();

      // Navigate within proj-1 (Lead -> Roadmap) and back via Browser Back (popstate)
      await act(async () => {
        click(railButtonByLabel('Roadmap'));
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-1/roadmap');
      assert.equal(hostWindowGetCount(), windowGetsBefore, 'Navigation within project does not re-call host.window.get');

      await act(async () => {
        dom.win.history.go(-1);
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-1');
      assert.equal(bridge.resetEpoch ?? 0, epochBefore, 'Intra-project popstate must not call bridge.reset()');
      assert.equal(sentFrames.filter((f) => f.ch === 'projects:switch').length, resetCallsBefore, 'Intra-project popstate must not resend projects:switch');
      assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'BrowserRouter intra-project draft', 'Unsent draft survives popstate');

      // Navigate to global /agents and Back via popstate -> still same project scope
      await act(async () => {
        click(railButtonByLabel('Agents'));
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/agents');
      await act(async () => {
        dom.win.history.go(-1);
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-1');
      assert.equal(bridge.resetEpoch ?? 0, epochBefore, 'Returning from /agents via popstate must not reset bridge');

      // Cross-project switchTo('proj-2') notifies webClient, resets bridge once, and pushes history
      await act(async () => {
        (dom.win.relayApp as { projects: { switchTo(to: string): void } }).projects.switchTo('proj-2');
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-2');
      assert.equal(bridge.resetEpoch ?? 0, epochBefore + 1, 'Cross-project switch must call bridge.reset() once');
      assert.ok(sentFrames.some((f) => f.ch === 'projects:switch' && f.to === 'proj-2'));

      // Browser Back from /p/proj-2 -> /p/proj-1 triggers cross-project switch back to proj-1
      await act(async () => {
        dom.win.history.go(-1);
        await flushMicrotasks(6);
      });
      assert.equal(dom.win.location.pathname, '/p/proj-1');
      assert.equal(bridge.resetEpoch ?? 0, epochBefore + 2);
      assert.ok(sentFrames.some((f) => f.ch === 'projects:switch' && f.to === 'proj-1'));
    } finally {
      sockets.length = 0;
      const restoreProp = (name: string, desc: PropertyDescriptor | undefined) => {
        if (desc) {
          Object.defineProperty(globalThis, name, desc);
        } else {
          delete (globalThis as any)[name];
        }
      };
      restoreProp('location', savedLoc);
      restoreProp('history', savedHist);
      restoreProp('WebSocket', savedWs);
      restoreProp('navigator', savedNav);
      restoreProp('localStorage', savedStorage);
      delete dom.win.relayApp;
      registerHostAdapter(null);
    }
  });
});
