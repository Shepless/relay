// The minimal fake DOM the settings screen tests render into (see settingsTestKit.tsx).

// Minimal DOM shim so React 19 `createRoot` + click events run deterministically in plain Node
export class FakeNode {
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

export function installFakeDom() {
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

export type FakeDom = ReturnType<typeof installFakeDom>;
