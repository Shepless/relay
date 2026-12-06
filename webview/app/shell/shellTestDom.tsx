import { noop } from './shellTestFixtures';

// The small fake DOM the Spatial Focus tests mount the whole app into (see shellTestKit.tsx).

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
