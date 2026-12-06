export const noop = () => undefined;

export class FakeNode {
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

export class FakeDocument extends FakeNode {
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

export function installFakeDom(protocol = 'vscode-webview:') {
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
