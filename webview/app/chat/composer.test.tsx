import * as assert from 'node:assert/strict';
import { act } from 'react';
import type { createRoot as CreateRootFn, Root } from 'react-dom/client';
import type { Session } from '../../../src/shared/contracts/journal';
import type { Work } from '../../../src/shared/contracts/dashboard';
import { connect, type RelayAppApi } from '../bridge';
import { ChatView, chatCacheOf, type ChatInside } from './ChatView';
import { Composer, toolChoices } from './Composer';

interface ListenerEntry {
  fn: (event: any) => void;
  capture: boolean;
}

class FakeNode {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, ListenerEntry[]>();
  scrollHeight = 40;
  scrollTop = 0;
  clientHeight = 200;
  selectionStart = 0;
  selectionEnd = 0;
  disabled = false;
  open = false;
  hidden = false;
  type = '';
  rows = 1;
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
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) {
      return null;
    }
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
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
  get data(): string {
    return this._text;
  }
  set data(next: string) {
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
      const moved = [...child.childNodes];
      for (const one of moved) {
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
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  setAttribute(name: string, value: string): void {
    const val = String(value);
    this.attrs.set(name, val);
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
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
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
      const entries = [...(node.listeners.get(String(evt.type)) ?? [])].filter((entry) => entry.capture === capture);
      for (const entry of entries) {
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
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const results: FakeNode[] = [];
    const match = (node: FakeNode): boolean => {
      if (node.nodeType !== 1) {
        return false;
      }
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        return node.className.split(/\s+/).includes(cls);
      }
      if (selector.startsWith('[aria-label="') && selector.endsWith('"]')) {
        return node.getAttribute('aria-label') === selector.slice(13, -2);
      }
      return node.tagName.toLowerCase() === selector.toLowerCase();
    };
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (match(child)) {
          results.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return results;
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
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = new FakeDocument();
  const winListeners = new Map<string, Set<(...args: any[]) => void>>();
  let rafId = 1;
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const fakeWindow: any = {
    document: doc,
    innerHeight: 900,
    Node: FakeNode,
    HTMLElement: FakeNode,
    HTMLIFrameElement: class {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener(type: string, fn: (...args: any[]) => void) {
      const set = winListeners.get(type) ?? new Set();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener(type: string, fn: (...args: any[]) => void) {
      winListeners.get(type)?.delete(fn);
    },
    matchMedia: () => ({ matches: false }),
    getSelection: () => null,
    requestAnimationFrame(cb: (t: number) => void) {
      const id = rafId++;
      const timer = setTimeout(() => {
        rafTimers.delete(id);
        cb(Date.now());
      }, 0);
      rafTimers.set(id, timer);
      return id;
    },
    cancelAnimationFrame(id: number) {
      const timer = rafTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        rafTimers.delete(id);
      }
    },
  };
  doc.defaultView = fakeWindow;
  (globalThis as any).window = fakeWindow;
  (globalThis as any).document = doc;
  (globalThis as any).Node = FakeNode;
  (globalThis as any).HTMLElement = FakeNode;
  (globalThis as any).HTMLIFrameElement = class {};
  (globalThis as any).requestAnimationFrame = fakeWindow.requestAnimationFrame;
  (globalThis as any).cancelAnimationFrame = fakeWindow.cancelAnimationFrame;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    doc,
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

function makeSession(id: string, agentName = 'Lead'): Session {
  return {
    id,
    agentName,
    runnerKind: 'claude',
    runnerSessionId: `r-${id}`,
    worktreeId: null,
    parentSessionId: null,
    dispatchId: null,
    state: 'idle',
    cwd: '/work/project',
    runner: null,
    baseTree: null,
    createdAt: 1,
    updatedAt: 1,
    doneAt: null,
  };
}

const makeWork = (sessionId: string): Work => ({
  sessionId,
  title: 'Chat',
  runId: null,
  active: false,
  root: { sessionId, agent: 'Lead', headline: null, state: 'idle', activity: '', since: null, reasons: [], result: null, dispatchId: null, startedAt: null, endedAt: null, verdict: null, children: [] },
  loops: [],
  updatedAt: 1,
  stage: 'your_turn',
  why: '',
  asks: false,
  asking: [],
  startedAt: 1,
  endedAt: null,
});

const INSIDE: ChatInside = {
  started: () => undefined,
  openChat: () => undefined,
  openJob: () => undefined,
  openFile: () => undefined,
};

interface HarnessOptions {
  drafts?: Record<string, string>;
  holdTranscripts?: boolean;
  sendOk?: boolean;
}

function createBridgeHarness(opts: HarnessOptions = {}) {
  let deliver: (data: unknown) => void = () => undefined;
  const serverDrafts = new Map<string, string>(Object.entries(opts.drafts ?? {}));
  const setDraftCalls: { sessionId: string; text: string }[] = [];
  const pendingTranscripts: { id: number; sessionId: string; reply: () => void }[] = [];
  const holdTranscripts = { current: Boolean(opts.holdTranscripts) };
  const sendOk = { current: opts.sendOk ?? true };

  const line: RelayAppApi = {
    getState: () => undefined,
    setState: () => undefined,
    onMessage: (handler) => {
      deliver = handler;
    },
    postMessage: (raw) => {
      const msg = raw as { type: string; id?: number; name?: string; params?: any };
      if (msg.type !== 'request' || typeof msg.id !== 'number') {
        return;
      }
      const id = msg.id;
      const respond = (value: unknown) => {
        queueMicrotask(() => deliver({ type: 'response', id, response: { ok: true, value } }));
      };
      switch (msg.name) {
        case 'agents.list':
          respond([{ name: 'Lead', icon: 'compass', isDefault: true, plain: false, runsOn: 'Claude Code', model: null, fallbacks: [] }]);
          break;
        case 'host.team.get':
          respond({ runners: ['Claude Code'], agents: [{ name: 'Lead', runsOn: 'Claude Code', model: null, fallbacks: [] }], catalog: {} });
          break;
        case 'host.said.get':
          respond({ messages: [] });
          break;
        case 'session.workers':
          respond([]);
          break;
        case 'session.work':
          respond(makeWork(String(msg.params.sessionId)));
          break;
        case 'session.setDraft':
          setDraftCalls.push({ sessionId: msg.params.sessionId, text: msg.params.text });
          serverDrafts.set(msg.params.sessionId, msg.params.text);
          respond({});
          break;
        case 'session.send':
        case 'session.interrupt':
          if (sendOk.current) {
            respond({ accepted: true });
          } else {
            queueMicrotask(() => deliver({ type: 'response', id, response: { ok: false, error: { code: 'refused', issues: ['Agent unavailable.'] } } }));
          }
          break;
        case 'session.transcript': {
          const sid = String(msg.params.sessionId);
          const reply = () =>
            respond({
              session: makeSession(sid, sid === 's2' ? 'Coder' : 'Lead'),
              turns: [],
              items: [],
              draft: serverDrafts.get(sid) ?? '',
              total: { items: 0, revisions: 0 },
            });
          if (holdTranscripts.current) {
            pendingTranscripts.push({ id, sessionId: sid, reply });
          } else {
            reply();
          }
          break;
        }
        default:
          respond({});
      }
    },
  };

  const bridge = connect(line);
  return {
    bridge,
    serverDrafts,
    setDraftCalls,
    holdTranscripts,
    sendOk,
    flushTranscripts(sessionId?: string) {
      for (let i = pendingTranscripts.length - 1; i >= 0; i--) {
        if (!sessionId || pendingTranscripts[i].sessionId === sessionId) {
          const [item] = pendingTranscripts.splice(i, 1);
          item.reply();
        }
      }
    },
  };
}

suite('Preserving unsent chat drafts across navigation', () => {
  let dom: ReturnType<typeof installFakeDom>;
  let container: FakeNode;
  let root: Root;

  setup(() => {
    dom = installFakeDom();
    container = dom.doc.createElement('div');
    dom.doc.body.appendChild(container);
    // Load react-dom/client after FakeDocument is on globalThis so canUseDOM & oninput detection succeed
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require('react-dom/client') as { createRoot: typeof CreateRootFn };
    root = createRoot(container as unknown as Element);
  });

  teardown(async () => {
    await act(async () => {
      root.unmount();
    });
    dom.restore();
  });

  test('typing in Lead chat, navigating away before 350 ms debounce, and returning restores draft immediately', async () => {
    const harness = createBridgeHarness();
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });

    const box1 = container.querySelector('[aria-label="Message"]');
    assert.ok(box1, 'Lead composer mounted');
    assert.equal(box1.value, '');

    // Type within the 350 ms debounce window — server has NOT received session.setDraft yet
    await act(async () => {
      setTextareaValue(box1, 'Draft before navigating to Roadmap');
    });
    assert.equal(harness.setDraftCalls.length, 0, 'debounced RPC has not fired yet');
    assert.equal(chatCacheOf(harness.bridge).drafts.get('s1'), 'Draft before navigating to Roadmap');

    // Navigate away to Roadmap (unmounts ChatView & Composer before 350 ms)
    await act(async () => {
      root.render(<div className="roadmap">Roadmap</div>);
    });
    assert.deepEqual(harness.setDraftCalls, [{ sessionId: 's1', text: 'Draft before navigating to Roadmap' }], 'unmount flushes pending draft');

    // Simulate returning while transcript fetch is still in flight or returns stale ''
    harness.holdTranscripts.current = true;
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
    });

    const box2 = container.querySelector('[aria-label="Message"]');
    assert.ok(box2, 'Lead composer restored immediately from cached transcript');
    assert.equal(box2.value, 'Draft before navigating to Roadmap', 'unsent text appears immediately on return');

    // Even if a stale transcript response returns draft: '', it must not clobber the cached draft
    harness.serverDrafts.set('s1', '');
    await act(async () => {
      harness.flushTranscripts('s1');
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Draft before navigating to Roadmap');

    // Clearing the draft back to empty and immediately navigating away keeps it empty on return
    await act(async () => {
      setTextareaValue(container.querySelector('[aria-label="Message"]')!, '');
    });
    assert.equal(chatCacheOf(harness.bridge).drafts.get('s1'), '');
    await act(async () => {
      root.render(<div className="roadmap">Roadmap</div>);
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '');
    harness.bridge.close?.();
  });

  test('delayed transcript hydration populates an untouched composer, but never overwrites newer typed text', async () => {
    const none = createBridgeHarness().bridge;
    const drafts: string[] = [];

    // Case 1: Untouched composer hydrates when delayed initialDraft arrives
    await act(async () => {
      root.render(
        <Composer
          bridge={none}
          cwd="/work"
          draftKey="s1"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft=""
          onDraft={(text) => drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '');

    await act(async () => {
      root.render(
        <Composer
          bridge={none}
          cwd="/work"
          draftKey="s1"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft="Persisted server draft"
          onDraft={(text) => drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Persisted server draft');
    assert.equal(drafts.length, 0, 'hydrating initialDraft does not re-emit onDraft');

    // Case 2: User types newer text before delayed hydration arrives -> newer text wins
    await act(async () => {
      root.render(
        <Composer
          bridge={none}
          cwd="/work"
          draftKey="s2"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft=""
          onDraft={(text) => drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
      await flushMicrotasks();
    });
    const box = container.querySelector('[aria-label="Message"]')!;
    await act(async () => {
      setTextareaValue(box, 'Newer typed text');
    });
    await act(async () => {
      root.render(
        <Composer
          bridge={none}
          cwd="/work"
          draftKey="s2"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft="Stale server draft"
          onDraft={(text) => drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Newer typed text');

    // Case 3: In ChatView, typing while a transcript refresh is in flight is not overwritten when the transcript arrives
    const harness = createBridgeHarness({ drafts: { s1: 'Older server draft' } });
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });
    const chatBox = container.querySelector('[aria-label="Message"]')!;
    assert.equal(chatBox.value, 'Older server draft');
    await act(async () => {
      setTextareaValue(chatBox, 'Edited before refresh completes');
    });
    // Trigger an external transcript load that still carries 'Older server draft'
    await act(async () => {
      root.render(<div />);
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Edited before refresh completes');
  });

  test('switching sessions flushes the old session draft to the old session and restores each session cleanly', async () => {
    const harness = createBridgeHarness({ drafts: { s2: 'Existing Coder draft' } });
    // Preload s1 and s2 transcripts so switching stays synchronous in the UI
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s1" inside={INSIDE} />);
      await flushMicrotasks();
    });
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s2" inside={INSIDE} />);
      await flushMicrotasks();
    });
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s1" inside={INSIDE} />);
      await flushMicrotasks();
    });

    const box1 = container.querySelector('[aria-label="Message"]')!;
    await act(async () => {
      setTextareaValue(box1, 'Lead wip draft');
    });

    // Switch sessionId prop on the same ChatView instance before debounce fires
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s2" inside={INSIDE} />);
      await flushMicrotasks();
    });

    assert.ok(
      harness.setDraftCalls.some((call) => call.sessionId === 's1' && call.text === 'Lead wip draft'),
      's1 pending draft flushed to s1 before switching',
    );
    assert.ok(
      !harness.setDraftCalls.some((call) => call.sessionId === 's2' && call.text === 'Lead wip draft'),
      's1 draft never leaked into s2',
    );
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Existing Coder draft');

    // Switch back to s1 -> Lead wip draft is still there
    await act(async () => {
      root.render(<ChatView bridge={harness.bridge} sessionId="s1" inside={INSIDE} />);
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Lead wip draft');

    // Also test direct Composer draftKey switching without remounting
    const s1Drafts: string[] = [];
    const s2Drafts: string[] = [];
    await act(async () => {
      root.render(
        <Composer
          bridge={harness.bridge}
          cwd="/work"
          draftKey="a"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft=""
          onDraft={(text) => s1Drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      setTextareaValue(container.querySelector('[aria-label="Message"]')!, 'Alpha pending');
    });
    await act(async () => {
      root.render(
        <Composer
          bridge={harness.bridge}
          cwd="/work"
          draftKey="b"
          status={{ busy: false, queued: 0, openQuestions: 0, held: false, needsResume: false, closed: false }}
          options={[]}
          initialDraft="Beta initial"
          onDraft={(text) => s2Drafts.push(text)}
          onSend={() => undefined}
          onStop={() => undefined}
          onContinue={() => undefined}
          onResume={() => undefined}
          onOption={() => undefined}
        />,
      );
    });
    assert.deepEqual(s1Drafts, ['Alpha pending']);
    assert.deepEqual(s2Drafts, []);
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Beta initial');
  });

  test('sending clears the draft cleanly so sent text does not reappear after navigation', async () => {
    const harness = createBridgeHarness({ drafts: { s1: 'Persisted before send' } });
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });

    const box = container.querySelector('[aria-label="Message"]')!;
    assert.equal(box.value, 'Persisted before send');

    await act(async () => {
      setTextareaValue(box, 'Message to send');
    });
    const sendBtn = container.querySelector('[aria-label="Send"]');
    assert.ok(sendBtn, 'Send button rendered');

    await act(async () => {
      sendBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks();
    });

    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '');
    assert.equal(chatCacheOf(harness.bridge).drafts.get('s1'), '');
    assert.equal(harness.setDraftCalls.at(-1)?.text, '');

    // Navigate away and return even if transcript momentarily returns stale draft text
    harness.holdTranscripts.current = true;
    await act(async () => {
      root.render(<div className="board">Board</div>);
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '', 'sent draft stays cleared on immediate return');

    harness.serverDrafts.set('s1', 'Message to send');
    await act(async () => {
      harness.flushTranscripts('s1');
      await flushMicrotasks();
    });
    assert.equal(container.querySelector('[aria-label="Message"]')?.value, '', 'stale transcript cannot resurrect sent draft');
  });

  test('refused send restores the draft in both the composer and cache, and bridge.reset clears cached drafts', async () => {
    const harness = createBridgeHarness({ sendOk: false });
    await act(async () => {
      root.render(<ChatView key="s1" bridge={harness.bridge} sessionId="s1" inside={INSIDE} project />);
      await flushMicrotasks();
    });

    await act(async () => {
      setTextareaValue(container.querySelector('[aria-label="Message"]')!, 'Keep me on failure');
    });
    const sendBtn = container.querySelector('[aria-label="Send"]')!;
    await act(async () => {
      sendBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks(8);
    });

    assert.equal(container.querySelector('[aria-label="Message"]')?.value, 'Keep me on failure');
    assert.equal(chatCacheOf(harness.bridge).drafts.get('s1'), 'Keep me on failure');

    harness.bridge.reset?.();
    assert.equal(chatCacheOf(harness.bridge).drafts.size, 0, 'switching projects resets in-memory draft cache');
  });
});

suite("A chat's AI tool picker", () => {
  test('offers the tool the chat is on, then every other tool set up, from the runners alone: no agent model or fallback is read or named', () => {
    // (the agent still carries an old model and fallbacks: they decide nothing and are never offered)
    const team = { runners: ['Claude Code', 'Antigravity', 'Codex'], agents: [{ name: 'Lead', runsOn: 'Codex', model: 'fable', fallbacks: ['Antigravity/gemini-4-neon'] }] };
    assert.deepEqual(toolChoices(team, 'Lead', 'Claude Code'), {
      current: 'Claude Code',
      choices: [
        { runner: 'Claude Code', label: 'Claude Code' },
        { runner: 'Antigravity', label: 'Antigravity' },
        { runner: 'Codex', label: 'Codex' },
      ],
    });
    // Moved to Antigravity: that is first, then the rest in their order, each named alone
    assert.deepEqual(toolChoices(team, 'Lead', 'Antigravity')?.choices.map((choice) => choice.label), ['Antigravity', 'Claude Code', 'Codex']);
    assert.equal(toolChoices(team, 'Lead', 'Antigravity')?.choices.some((choice) => choice.model !== undefined), false);
    // (nothing to offer until the chat says what it is on, for an agent not on the team, or before the team is read)
    assert.equal(toolChoices(team, 'Lead', undefined), undefined);
    assert.equal(toolChoices(team, 'Nobody', 'Claude Code'), undefined);
    assert.equal(toolChoices(undefined, 'Lead', 'Claude Code'), undefined);
  });
});
