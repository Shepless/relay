export class TestDomNode {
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

export class TestDomDoc extends TestDomNode {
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

export function createTestDom(width: number, height: number) {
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

export const noop = () => undefined;
export const flush = async () => {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
};

export const clickNode = (n: TestDomNode) => n.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
