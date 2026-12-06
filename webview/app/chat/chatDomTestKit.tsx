// The fake DOM the interactive Approach B chat tests (chatApproachB.test.tsx) mount the Lead page and Composer into.
// A plain module, imported, never copied.

import { FakeDocument, FakeNode } from "./chatFakeDomTestKit";

export function createInteractiveDom() {
  const saved = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    Node: (globalThis as any).Node,
    Element: (globalThis as any).Element,
    HTMLElement: (globalThis as any).HTMLElement,
    HTMLTextAreaElement: (globalThis as any).HTMLTextAreaElement,
    HTMLIFrameElement: (globalThis as any).HTMLIFrameElement,
    requestAnimationFrame: (globalThis as any).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as any).cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = new FakeDocument();
  const FakeIFrame = class {};
  const winListeners: {
    type: string;
    fn: (event: any) => void;
    capture: boolean;
  }[] = [];
  let rafId = 1;
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const fakeWindow: any = {
    document: doc,
    innerWidth: 1200,
    innerHeight: 900,
    Node: FakeNode,
    Element: FakeNode,
    HTMLElement: FakeNode,
    HTMLTextAreaElement: FakeNode,
    HTMLIFrameElement: FakeIFrame,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener(
      type: string,
      fn: (event: any) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture =
        typeof options === "boolean" ? options : Boolean(options?.capture);
      winListeners.push({ type, fn, capture });
    },
    removeEventListener(
      type: string,
      fn: (event: any) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture =
        typeof options === "boolean" ? options : Boolean(options?.capture);
      const idx = winListeners.findIndex(
        (entry) =>
          entry.type === type && entry.fn === fn && entry.capture === capture,
      );
      if (idx >= 0) {
        winListeners.splice(idx, 1);
      }
    },
    dispatchEvent(event: Record<string, any>) {
      return doc.body.dispatchEvent(event);
    },
    dispatchToWindowListeners(
      evt: Record<string, any>,
      capture: boolean,
      isStopped: () => boolean,
    ) {
      for (const entry of [...winListeners].filter(
        (item) => item.type === String(evt.type) && item.capture === capture,
      )) {
        evt.currentTarget = fakeWindow;
        entry.fn(evt);
        if (isStopped()) {
          break;
        }
      }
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
  (globalThis as any).Element = FakeNode;
  (globalThis as any).HTMLElement = FakeNode;
  (globalThis as any).HTMLTextAreaElement = FakeNode;
  (globalThis as any).HTMLIFrameElement = FakeIFrame;
  (globalThis as any).requestAnimationFrame = fakeWindow.requestAnimationFrame;
  (globalThis as any).cancelAnimationFrame = fakeWindow.cancelAnimationFrame;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    doc,
    win: fakeWindow,
    restore() {
      for (const timer of rafTimers.values()) {
        clearTimeout(timer);
      }
      rafTimers.clear();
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
