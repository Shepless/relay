import type { HostRequestName } from '../../../src/shared/contracts/webviewProtocol';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { Plan, PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';
import type { SliceEvent } from '../../../src/shared/contracts/slices';
import { entriesOf } from './model';

// Shared fixtures for the shell screen tests (shell*.test.tsx): the sample plan and its slices, a fake bridge,
// and the small fake DOM the Spatial Focus tests mount the whole app into. A plain module, imported, never copied.

export const noop = () => undefined;
export const MIN = 60_000;
export const NOW = new Date(2026, 10, 20, 18, 0).getTime();
export const record = (state: 'building' | 'checking' | 'reviewing' | 'awaiting' | 'merging' | 'done' | 'failed', extra: Record<string, unknown> = {}) => ({ id: `rec-${state}`, project: '/w', specPath: 'x', state, reason: null, runId: `run-${state}`, mergeCommit: null, mergedInto: null, mergedAt: null, createdAt: NOW - 60 * MIN, updatedAt: NOW - 3 * MIN, detail: '', tries: null, retry: null, ...extra });
export const slice = (file: string, title: string, line: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({ specPath: `.relay/milestones/v1/${file}`, specFile: file, title, hasSpec: true, step: 1, needs: [], unlocks: [], status: 'agreed', checked: false, blockedOn: [], acceptance: { total: 4 }, report: null, landing: null, noTests: false, runId: null, sessionId: null, line, ...extra });
export const slices = [
  slice('01-core.md', 'Core backend', 'Done · merged into milestone/v1 as 3f2a91c', { record: record('done', { mergeCommit: '3f2a91c', mergedInto: 'milestone/v1', mergedAt: NOW - 120 * MIN, updatedAt: NOW - 120 * MIN, workChat: { sessionId: 'chat-1', agent: 'Lead' } }) as never, chatId: 'chat-1' }),
  slice('02-queue.md', 'Job queue', 'Merging · settling a clash in index.ts, then the tests again', { record: record('merging', { detail: 'settling a clash in index.ts, then the tests again', updatedAt: NOW - 1 * MIN, workChat: { sessionId: 'coder-2', agent: 'Coder' } }) as never, chatId: 'chat-2' }),
  slice('03-grid.md', 'Scrapbook grid', 'Failed · the tests still fail after 3 tries (npm test)', { record: record('failed', { reason: 'the tests still fail after 3 tries (npm test)', retry: 'build', tries: { n: 3, of: 3 }, updatedAt: NOW - 12 * MIN, workChat: { sessionId: 'coder-3', agent: 'Coder' } }) as never, chatId: 'chat-3' }),
  slice('04-prompts.md', 'Prompts', 'Plan · ready to build'),
  // (a plan never agreed, as plans once were: it gates nothing, and is built from as it is written)
  slice('05-arcs.md', 'Arcs', 'Plan · ready to build', { status: 'draft' }),
  slice('06-voices.md', 'Voices', 'Plan · waits for Prompts', { blockedOn: ['Prompts'] }),
  slice('07-timeline.md', 'Timeline', 'Build · try 2 of 3, fixing what the review asked for', { record: record('building', { detail: 'try 2 of 3, fixing what the review asked for', tries: { n: 2, of: 3 }, sentBack: [{ n: 1, at: NOW - 6 * MIN, why: 'review', by: [{ agent: 'Reviewer', said: 'Rename **it** to parse.' }, { agent: 'UIDesigner', said: null }], command: null, state: 'fixing' }], updatedAt: NOW - 5 * MIN }) as never }),
  slice('08-stitcher.md', 'Stitcher', 'Plan · waits for Timeline', { status: 'draft', blockedOn: ['Timeline'] }),
];
export const milestone = (extra: Partial<PlanMilestone> = {}): PlanMilestone => ({ id: 'v1', title: 'Foundation', status: 'In progress', tone: 'working', hint: '', summary: [], roadmapPath: 'r.md', total: slices.length, done: 1, canPlan: false, ready: ['.relay/milestones/v1/04-prompts.md'], serial: false, next: null, planning: null, slices, record: { branch: 'milestone/v1', baseBranch: 'main', state: 'open', reason: null, mergeCommit: null, mergedAt: null }, ...extra });
export const plan = (m: PlanMilestone = milestone()): Plan => ({ title: 'WAN Editor roadmap', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: 'npm test', news: [], recent: [], problems: [], total: slices.length, done: 1, milestones: [m] });
export const entries = entriesOf(plan());
export const entry = (n: string) => entries.find((candidate) => candidate.n === n) as (typeof entries)[number];
export const event = (seq: number, kind: SliceEvent['kind'], state: SliceEvent['state'], text: string, minutesAgo: number): SliceEvent => ({ seq, sliceId: 's', runId: 'r', at: NOW - minutesAgo * MIN, kind, state, text });
export const history = [event(1, 'state', 'building', '', 40), event(2, 'state', 'checking', '', 20), event(2.5, 'state', 'reviewing', '', 15), event(3, 'state', 'merging', '', 10), event(4, 'clash', null, 'a clash in index.ts was settled by its builder', 8), event(5, 'state', 'failed', 'the tests fail once it is combined with what was merged before it', 6), event(6, 'retry', null, 'merging it was tried again', 4), event(7, 'state', 'merging', '', 4), event(8, 'state', 'done', 'merged into milestone/v1 as 3f2a91c', 2)];
export const sliceAct = { retry: noop, openChat: noop, openFile: noop, openAgent: noop, remove: noop, fix: noop, settle: noop, setAside: noop, refine: noop };
export const bridge = { host: async () => ({ ok: false }), request: async () => ({ ok: false }), onChanges: () => noop, on: () => noop } as never;

export function createSpatialDom(width: number, height: number) {
  class SNode {
    nodeType: number;
    nodeName: string;
    tagName: string;
    parentNode: SNode | null = null;
    childNodes: SNode[] = [];
    ownerDocument: SDoc;
    style: Record<string, string> = {};
    attrs = new Map<string, string>();
    dataset: Record<string, string> = {};
    listeners = new Map<string, { fn: (event: any) => void; capture: boolean }[]>();
    disabled = false;
    hidden = false;
    type = '';
    scrollTop = 0;
    scrollHeight = 0;
    clientHeight = height;
    selectionStart = 0;
    selectionEnd = 0;
    private _text = '';
    private _value = '';
    constructor(tag: string, doc: SDoc, nodeType = 1) {
      this.nodeType = nodeType;
      this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : nodeType === 11 ? '#document-fragment' : tag.toUpperCase();
      this.tagName = this.nodeName;
      this.ownerDocument = doc;
    }
    get firstChild(): SNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): SNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): SNode | null {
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
    appendChild(c: SNode): SNode {
      return this.insertBefore(c, null);
    }
    insertBefore(c: SNode, ref: SNode | null): SNode {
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
    removeChild(c: SNode): SNode {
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
    getBoundingClientRect() {
      return { top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20 };
    }
    closest(selector: string): SNode | null {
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
    contains(other: SNode | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) {
          return true;
        }
        cur = cur.parentNode;
      }
      return false;
    }
    addEventListener(type: string, fn: (e: any) => void, options?: boolean | { capture?: boolean }): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const list = this.listeners.get(type) ?? [];
      list.push({ fn, capture });
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: (e: any) => void, options?: boolean | { capture?: boolean }): void {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const list = this.listeners.get(type);
      if (list) {
        this.listeners.set(type, list.filter((e) => e.fn !== fn || e.capture !== capture));
      }
    }
    dispatchEvent(event: Record<string, any>): boolean {
      const chain: SNode[] = [this];
      let cur: SNode | null = this.parentNode;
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
      const call = (n: SNode, cap: boolean) => {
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
    querySelector(sel: string): SNode | null {
      const parts = sel.split(',').map((s) => s.trim());
      return this.findAll((n) => parts.some((p) => n.matches(p)))[0] ?? null;
    }
  }
  class SDoc extends SNode {
    body: SNode;
    documentElement: SNode;
    activeElement: SNode | null = null;
    defaultView: any = null;
    title = 'Relay';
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
    createElement(t: string): SNode {
      return new SNode(t, this, 1);
    }
    createElementNS(_ns: string, t: string): SNode {
      return new SNode(t, this, 1);
    }
    createTextNode(t: string): SNode {
      const n = new SNode('#text', this, 3);
      n.nodeValue = t;
      return n;
    }
    createComment(t: string): SNode {
      const n = new SNode('#comment', this, 8);
      n.nodeValue = t;
      return n;
    }
    createDocumentFragment(): SNode {
      return new SNode('#document-fragment', this, 11);
    }
    getElementById(): SNode | null {
      return null;
    }
  }
  const saved = {
    window: (globalThis as any).window, document: (globalThis as any).document, Node: (globalThis as any).Node,
    Element: (globalThis as any).Element, HTMLElement: (globalThis as any).HTMLElement, HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    localStorage: (globalThis as any).localStorage,
    sessionStorage: (globalThis as any).sessionStorage, requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame, IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
    ResizeObserver: (globalThis as any).ResizeObserver, getComputedStyle: (globalThis as any).getComputedStyle,
    fetch: (globalThis as any).fetch,
  };
  const doc = new SDoc();
  const localMap = new Map<string, string>();
  const sessMap = new Map<string, string>();
  let rafId = 1;
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const raf = (cb: (t: number) => void) => {
    const id = rafId++;
    rafTimers.set(id, setTimeout(() => {
      rafTimers.delete(id);
      cb(Date.now());
    }, 0));
    return id;
  };
  const caf = (id: number) => {
    const t = rafTimers.get(id);
    if (t) {
      clearTimeout(t);
      rafTimers.delete(id);
    }
  };
  const win: any = {
    document: doc,
    location: { protocol: 'vscode-webview:', pathname: '/', search: '', origin: 'http://localhost', assign: noop },
    history: { pushState: noop, replaceState: noop },
    localStorage: { getItem: (k: string) => localMap.get(k) ?? null, setItem: (k: string, v: string) => localMap.set(k, v), removeItem: (k: string) => localMap.delete(k) },
    sessionStorage: { getItem: (k: string) => sessMap.get(k) ?? null, setItem: (k: string, v: string) => sessMap.set(k, v), removeItem: (k: string) => sessMap.delete(k) },
    innerWidth: width,
    innerHeight: height,
    Node: SNode,
    Element: SNode,
    HTMLElement: SNode,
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
  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  (globalThis as any).Node = SNode;
  (globalThis as any).Element = SNode;
  (globalThis as any).HTMLElement = SNode;
  (globalThis as any).HTMLIFrameElement = win.HTMLIFrameElement;
  (globalThis as any).localStorage = win.localStorage;
  (globalThis as any).sessionStorage = win.sessionStorage;
  (globalThis as any).requestAnimationFrame = raf;
  (globalThis as any).cancelAnimationFrame = caf;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (globalThis as any).getComputedStyle = win.getComputedStyle;
  (globalThis as any).fetch = win.fetch;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return {
    doc, win, container, localMap,
    restore() {
      for (const t of rafTimers.values()) {
        clearTimeout(t);
      }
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

export function makeShellTestBridge(extra: { plan?: Plan; dashboard?: Partial<Dashboard>; requests?: string[] } = {}) {
  const samplePlan = extra.plan ?? plan();
  const views: Record<string, unknown> = {
    plan: samplePlan,
    dashboard: {
      needsYou: [{ kind: 'answer', text: 'Pick?', question: 'Keep strip per project?', own: true, agent: 'Coder', sessionId: 's-q', chatId: 's-q', runId: 'r-q', questionId: 'q1', gateId: null, at: NOW - MIN, options: [{ id: 'a', label: 'Yes' }] }],
      yourTurn: [], now: [], recent: [], usage: [],
      ...extra.dashboard,
    },
    proposals: [],
    sessions: [{ id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/w', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null, project: true }],
    projectChat: { sessionId: 'lead-1', agent: 'Lead', problem: null },
    adding: null,
    productServices: [],
    product: { recipe: { start: 'npm start', stop: 'pkill node', url: 'http://127.0.0.1:3000' }, problem: null, targets: [], backups: [], run: { target: 'main', state: 'running', url: 'http://127.0.0.1:3000', reason: null, copied: false } },
    git: { branch: 'main', main: 'main', ahead: 0, behind: 0, dirty: [], commits: [] },
    knowledge: { topics: [] },
    team: { runners: [], topics: [], agents: [], catalog: {} },
    subs: [],
    health: { now: [], earlier: [], checkedAt: NOW, file: null },
  };
  const b = {
    request: async (name: string) => {
      extra.requests?.push(name);
      if (name === 'session.transcript') {
        return { ok: true, value: { session: { id: 'lead-1', agentName: 'Lead', runnerKind: 'claude', runnerSessionId: 'r1', worktreeId: null, parentSessionId: null, dispatchId: null, state: 'idle', cwd: '/w', runner: null, baseTree: null, createdAt: NOW, updatedAt: NOW, doneAt: null }, turns: [], items: [], draft: '', nextBefore: null } };
      }
      if (name === 'session.workers') {
        return { ok: true, value: [] };
      }
      if (name === 'session.work') {
        return { ok: true, value: { sessionId: 'lead-1', title: 'Lead', runId: null, active: false, root: { sessionId: 'lead-1', agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] }, loops: [], updatedAt: NOW, stage: 'your_turn', why: '', asks: false, asking: [], startedAt: NOW, endedAt: null } };
      }
      if (name === 'agents.list') {
        return { ok: true, value: [{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }] };
      }
      return { ok: true, value: {} };
    },
    host: async (name: HostRequestName, params: any) => {
      if (name === 'host.window.get') {
        return { ok: true, value: {} };
      }
      if (name === 'host.setup.get') {
        return { ok: true, value: { root: '/w', open: false, openedAt: 0, hidden: false, items: [] } };
      }
      if (name === 'host.run.get') {
        return { ok: true, value: views.product };
      }
      if (name === 'host.viewer.inRelay') {
        return { ok: true, value: { file: params?.path ?? 'a.ts', src: 'const x = 1;', pdfWorker: '' } };
      }
      if (name === 'host.team.get') {
        return { ok: true, value: { runners: ['Claude Code'], agents: [{ name: 'Lead', runsOn: 'Claude Code', model: null, fallbacks: [] }], catalog: {} } };
      }
      if (name === 'host.app.get') {
        return { ok: true, value: { startAtLogin: true, notify: true, newCore: true } };
      }
      if (name === 'host.theme.get') {
        return { ok: true, value: { theme: 'original' } };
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
    onChanges: () => noop, onStream: () => noop, on: () => noop, onRefresh: () => noop,
    onShow: () => noop, onShowFile: () => noop, onShowSection: () => noop, onShowSlice: () => noop,
    onSay: () => noop, onAsk: () => noop, onSettled: () => noop, wantModels: noop,
  };
  return b as never;
}
