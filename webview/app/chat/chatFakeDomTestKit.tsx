// The fake DOM nodes the interactive Approach B chat tests (chatApproachB.test.tsx) mount into; the window
// around them is built by createInteractiveDom() in chatDomTestKit.tsx. A plain module, imported, never copied.

// The fake window calls its own listeners when an event passes through it (capture first, bubble last).
export interface WindowListenerHook {
  dispatchToWindowListeners(
    evt: Record<string, any>,
    capture: boolean,
    isStopped: () => boolean,
  ): void;
}

export class FakeNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<
    string,
    { fn: (event: any) => void; capture: boolean }[]
  >();
  disabled = false;
  open = false;
  hidden = false;
  type = "";
  rows = 1;
  scrollHeight = 40;
  scrollTop = 0;
  clientHeight = 200;
  selectionStart = 0;
  selectionEnd = 0;
  private _text = "";
  private _value = "";

  constructor(tag: string, doc: FakeDocument, nodeType = 1) {
    this.nodeType = nodeType;
    this.nodeName =
      nodeType === 3
        ? "#text"
        : nodeType === 8
          ? "#comment"
          : nodeType === 11
            ? "#document-fragment"
            : tag.toUpperCase();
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
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) {
      return null;
    }
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get namespaceURI(): string {
    return "http://www.w3.org/1999/xhtml";
  }
  get nodeValue(): string {
    return this._text;
  }
  set nodeValue(next: string) {
    this._text = next ?? "";
  }
  get data(): string {
    return this._text;
  }
  set data(next: string) {
    this._text = next ?? "";
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) {
      return this._text;
    }
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(next: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = String(next ?? "");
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
    this._value = String(next ?? "");
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(next: string) {
    if (next) {
      this.attrs.set("class", next);
    } else {
      this.attrs.delete("class");
    }
  }
  appendChild(child: FakeNode): FakeNode {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (child.nodeType === 11) {
      for (const piece of [...child.childNodes]) {
        this.insertBefore(piece, ref);
      }
      return child;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx >= 0) {
      this.childNodes.splice(idx, 0, child);
    } else {
      this.childNodes.push(child);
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
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  setAttribute(name: string, value: string): void {
    const val = String(value);
    this.attrs.set(name, val);
    if (name === "disabled") {
      this.disabled = true;
    }
    if (name === "hidden") {
      this.hidden = true;
    }
    if (name === "open") {
      this.open = true;
    }
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "disabled") {
      this.disabled = false;
    }
    if (name === "hidden") {
      this.hidden = false;
    }
    if (name === "open") {
      this.open = false;
    }
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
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
  matches(selectorList: string): boolean {
    if (this.nodeType !== 1) {
      return false;
    }
    const matchSingle = (sel: string): boolean => {
      const s = sel.trim();
      if (!s) {
        return false;
      }
      if (s.endsWith(":not([hidden])")) {
        if (this.hidden || this.hasAttribute("hidden")) {
          return false;
        }
        return matchSingle(s.slice(0, -":not([hidden])".length));
      }
      if (s.startsWith("[") && s.endsWith("]")) {
        const eq = s.indexOf("=");
        if (eq < 0) {
          return this.hasAttribute(s.slice(1, -1));
        }
        const attr = s.slice(1, eq);
        const expected = s.slice(eq + 1, -1).replace(/^"|"$/g, "");
        return this.getAttribute(attr) === expected;
      }
      if (s.startsWith(".")) {
        const classes = s.slice(1).split(".");
        const own = this.className.split(/\s+/);
        return classes.every((c) => own.includes(c));
      }
      return this.tagName.toLowerCase() === s.toLowerCase();
    };
    return selectorList.split(",").some(matchSingle);
  }
  closest(selector: string): FakeNode | null {
    if (this.matches(selector)) {
      return this;
    }
    for (let cur = this.parentNode; cur; cur = cur.parentNode) {
      if (cur.matches(selector)) {
        return cur;
      }
    }
    return null;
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
  querySelectorAll(selector: string): FakeNode[] {
    return this.findAll((node) => node.matches(selector));
  }
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  addEventListener(
    type: string,
    fn: (event: any) => void,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(
    type: string,
    fn: (event: any) => void,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (list) {
      this.listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn || entry.capture !== capture),
      );
    }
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
    const win = this.ownerDocument.defaultView as WindowListenerHook | null;
    const callWin = (capture: boolean) => {
      win?.dispatchToWindowListeners(evt, capture, () => stopped);
    };
    const callPhase = (node: FakeNode, capture: boolean) => {
      for (const entry of [
        ...(node.listeners.get(String(evt.type)) ?? []),
      ].filter((item) => item.capture === capture)) {
        evt.currentTarget = node;
        entry.fn(evt);
        if (stopped) {
          break;
        }
      }
    };
    callWin(true);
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
      if (!stopped) {
        callWin(false);
      }
    }
    return !evt.defaultPrevented;
  }
}

export class FakeDocument extends FakeNode {
  body: FakeNode;
  documentElement: FakeNode;
  activeElement: FakeNode | null = null;
  defaultView: any = null;
  oninput: any = null;
  onchange: any = null;
  constructor() {
    super("#document", null as unknown as FakeDocument, 9);
    this.ownerDocument = this;
    this.documentElement = new FakeNode("html", this);
    this.body = new FakeNode("body", this);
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
    const n = new FakeNode("#text", this, 3);
    n.nodeValue = text;
    return n;
  }
  createComment(text: string): FakeNode {
    const n = new FakeNode("#comment", this, 8);
    n.nodeValue = text;
    return n;
  }
  createDocumentFragment(): FakeNode {
    return new FakeNode("#document-fragment", this, 11);
  }
}
