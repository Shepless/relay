// @vitest-environment jsdom
import { ADAPTER_CAPABILITIES, type PreviewConfig } from '@relay-v3/contract';
import { act, Profiler, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { AppShell } from '../../layouts/AppShell';
import { parseHash } from '../../layouts/nav';
import { Preview } from '../../screens/Preview';
import type { FrameScheduler } from '../../transport/raf-batcher';
import { TransportProvider } from '../../transport/react';
import { RelaySocket } from '../../transport/ws';
import { BELOW_MD } from '../../ui/use-media-query';
import { useAnnotation, type Annotation } from './useAnnotation';
import { useDevBridge, type BridgePick } from './useDevBridge';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Radix's toggle group and SegmentedControl measure and focus what they sit in; jsdom has none of it.
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => undefined;
Element.prototype.hasPointerCapture = () => false;
type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
const ORIGIN = 'http://p-a.preview.test';
const CONFIG: PreviewConfig = { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: true };
const status = (state: string, extra: object = {}) => ({
  state,
  url: state === 'running' ? `${ORIGIN}/` : null,
  pinned: false,
  services: [],
  surface: 'web',
  capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities,
  config: CONFIG,
  adapter: 'web-process',
  target: null,
  targets: [{ branch: 'main', path: '/work/p-a' }],
  ...extra,
});

/** The Preview page on a socket over a fake wire; `show` answers its view as the server, `answer` the last call of a name. */
function renderPreview(phone: boolean, onRender?: () => void) {
  if (phone) (window as { matchMedia?: unknown }).matchMedia = (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} });
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  const frames: FrameScheduler = { request: () => 1, cancel: () => undefined };
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), { frames, timer: () => () => undefined });
  act(() => events?.opened());
  const screen = <Preview projectId="p-a" />;
  act(() =>
    createRoot(document.body.appendChild(document.createElement('div'))).render(
      <TransportProvider socket={socket}>
        <AppShell location={parseHash('#/p/p-a/preview')} sidebarHeader={null} version={null} updateTo={null}>
          {onRender ? <Profiler id="preview" onRender={onRender}>{screen}</Profiler> : screen}
        </AppShell>
      </TransportProvider>,
    ),
  );
  let rev = 0;
  const show = (state: string, extra: object = {}) => {
    const subId = sent.findLast((message) => message.view?.name === 'preview')?.subId;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: ++rev, view: { name: 'preview', value: status(state, extra) } })));
  };
  const calls = (name: string) => sent.filter((message) => message.call?.name === name);
  const answer = async (name: string) => {
    const callId = calls(name).at(-1)?.callId;
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId, answer: { name, output: { sessionId: '3f0a1c52-7b1e-4c1d-9a55-0d2f6e8b1a10', screenshotPath: null, messageSent: true } } })));
  };
  const fail = async (name: string, message: string) => {
    const callId = calls(name).at(-1)?.callId;
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId, error: { code: 'failed', message } })));
  };
  return { show, calls, answer, fail };
}
const el = (selector: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`nothing matches ${selector}`);
  return found;
};
const control = (label: string): HTMLElement => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('button')).find((each) => each.textContent.trim() === label || each.getAttribute('aria-label') === label);
  if (found === undefined) throw new Error(`no control ${label}`);
  return found;
};
const click = (element: HTMLElement) => act(() => element.click());
const typeNote = (label: string, value: string) =>
  act(() => {
    const field = el(`textarea[aria-label="${label}"]`);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const pointer = (type: string, x: number, y: number) => act(() => void el('[data-annotate-capture]').dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })));
const drag = (from: [number, number], to: [number, number]) => {
  pointer('pointerdown', ...from);
  pointer('pointermove', ...to);
  pointer('pointerup', ...to);
};
/** A message from the page's own Dev Bridge, as the frame's window at the preview's origin. */
const bridge = (data: object) => {
  const frame = el('iframe') as HTMLIFrameElement;
  act(() => void window.dispatchEvent(new MessageEvent('message', { data: { __relayDevBridge: 1, ...data }, origin: ORIGIN, source: frame.contentWindow })));
};
afterEach(() => { document.body.innerHTML = ''; delete (window as { matchMedia?: unknown }).matchMedia; });
test('desktop: Pick element via the Dev Bridge and Draw box fill the tray; category, note and delete edit it; Send carries route, errors and pins', async () => {
  const screen = renderPreview(false);
  screen.show('running');
  const post = vi.spyOn((el('iframe') as HTMLIFrameElement).contentWindow as Window, 'postMessage');
  bridge({ type: 'route', route: '/billing', scrollY: 0 });
  bridge({ type: 'scroll', scrollY: 240.6 });
  bridge({ type: 'console', level: 'error', message: 'TypeError: amount' });
  bridge({ type: 'network', method: 'POST', url: '/api/pay', status: 500 });
  click(control('Annotate')); // the framed page still gets the picker's hover and click
  expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'picker', enabled: true }, ORIGIN); // Pick is the tool on entry
  bridge({ type: 'pick', selector: 'header > .nav-cta', text: 'Upgrade', rect: { x: 100.4, y: -3, width: 90, height: 32 } });
  const picked = el('button[aria-label="Pin 1, header > .nav-cta"]').parentElement as HTMLElement;
  expect([picked.style.top, picked.style.height]).toEqual(['0px', '29px']); // clipped at the top edge, not shifted down
  click(control('Draw box'));
  expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'picker', enabled: false }, ORIGIN);
  drag([10, 20], [130, 100]);
  drag([5, 5], [8, 8]); // a stray tap is not a box
  expect(el('[data-annotate-surface]').textContent).toContain('120 × 80');
  expect(document.querySelectorAll('section[aria-label^="Annotation"]')).toHaveLength(2);
  click(within('Category for annotation 2', 'Performance'));
  typeNote('Note for annotation 2', 'plans grid is cramped');
  click(control('Remove annotation 1')); // the box is renumbered to 1
  expect(document.querySelectorAll('section[aria-label^="Annotation"]')).toHaveLength(1);
  expect(el('textarea[aria-label="Note for annotation 1"]')).not.toBeNull();
  vi.spyOn(el('[data-annotate-surface]'), 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ width: 120.4, height: 640 }));
  click(control('Send to Lead Chat'));
  bridge({ type: 'captured', id: (post.mock.calls.at(-1)?.[0] as { id: string }).id, dataUrl: null });
  await act(async () => undefined);
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({
    kind: 'web',
    route: '/billing',
    scrollY: 241,
    viewport: { width: 120, height: 640 }, // a narrow Device Mode pane is sent as it is, not clamped up
    target: null,
    pins: [{ n: 1, mode: 'box', category: 'performance', note: 'plans grid is cramped', selector: null, rect: { x: 10, y: 20, width: 120, height: 80 } }],
    consoleErrors: ['TypeError: amount'],
    networkErrors: ['POST /api/pay 500'],
  });
  await screen.answer('preview.annotate');
  expect(document.querySelector('aside[aria-label="Annotations"]')).toBeNull(); // sent: the session ends
  expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'picker', enabled: false }, ORIGIN);
});

/** The chip `label` inside the radio group named `group`. */
function within(group: string, label: string): HTMLElement {
  const chip = Array.from(el(`[role="radiogroup"][aria-label="${group}"]`).querySelectorAll<HTMLElement>('button')).find((each) => each.textContent === label);
  if (chip === undefined) throw new Error(`no ${label} in ${group}`);
  return chip;
}
test('without a Dev Bridge only Draw box works; Annotate is off unless the preview runs', async () => {
  const screen = renderPreview(false);
  screen.show('stopped');
  expect((control('Annotate') as HTMLButtonElement).disabled).toBe(true);
  screen.show('running');
  click(control('Annotate'));
  expect((control('Pick element') as HTMLButtonElement).disabled).toBe(true);
  drag([0, 0], [50, 40]);
  click(control('Send to Lead Chat'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({ kind: 'web', route: '/', scrollY: 0, consoleErrors: [], networkErrors: [], pins: [{ n: 1, mode: 'box' }] });
  await screen.fail('preview.annotate', 'Lead is busy');
  expect(el('[role="alert"]').textContent).toBe('Lead is busy');
  click(control('Exit annotate')); // a failed send does not follow the owner into the next session
  click(control('Annotate'));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  drag([0, 0], [50, 40]);
  click(control('Send to Lead Chat'));
  click(control('Exit annotate'));
  click(control('Annotate'));
  await screen.answer('preview.annotate'); // the answer for the session already left does not close this one
  expect(document.querySelector('aside[aria-label="Annotations"]')).not.toBeNull();
});
test('phone: Annotate takes the screen with one 48px bar; a dropped box opens the undimmed pin sheet; Pins, Escape and Send work', async () => {
  const screen = renderPreview(true);
  screen.show('running');
  click(control('Annotate'));
  expect(document.querySelector('aside[aria-label="Annotations"]')).toBeNull();
  expect(document.querySelector('[aria-label="Pin details"]')).toBeNull();
  drag([20, 30], [220, 260]);
  const pin = el('button[aria-label^="Pin 1"]'); // 28px to touch
  const sheet = el('[aria-label="Pin details"]');
  expect(sheet.getAttribute('aria-modal')).toBe('false');
  expect(document.querySelector('[aria-modal="true"]')).toBeNull();
  expect(pin.closest('[class*="opacity-"]')).toBeNull(); // nothing dims the pins
  click(within('Category for annotation 1', 'Copy'));
  typeNote('Note for annotation 1', 'wording');
  click(control('Done'));
  expect(document.querySelector('[aria-label="Pin details"]')).toBeNull();
  click(pin);
  expect(document.querySelector('[aria-label="Pin details"]')).not.toBeNull();
  click(control('Close pin sheet'));
  click(control('Pins, 1'));
  expect(document.querySelector('[aria-label="Pin details"]')).not.toBeNull();
  click(control('Send'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({ kind: 'web', pins: [{ n: 1, category: 'copy', note: 'wording' }] });
  await screen.answer('preview.annotate');
  expect(document.querySelector('[role="dialog"][aria-label="Annotate"]')).toBeNull();
  click(control('Annotate'));
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(document.querySelector('[role="dialog"][aria-label="Annotate"]')).toBeNull(); // Escape leaves the stage
});
test('Dev Bridge scroll updates do not re-render PreviewScreen, propagate lazily on send, and reset to 0 on a new pageKey', async () => {
  const onRender = vi.fn();
  const screen = renderPreview(false, onRender);
  screen.show('running', { startedAt: 1 });
  const rendersBeforeScroll = onRender.mock.calls.length;
  bridge({ type: 'scroll', scrollY: 120.4 });
  bridge({ type: 'scroll', scrollY: 340.6 });
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeScroll);
  click(control('Annotate'));
  drag([10, 20], [110, 80]);
  const rendersWhileAnnotating = onRender.mock.calls.length;
  bridge({ type: 'scroll', scrollY: 412.7 });
  expect(onRender).toHaveBeenCalledTimes(rendersWhileAnnotating);
  click(control('Send to Lead Chat'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({ kind: 'web', scrollY: 413 });
  await screen.answer('preview.annotate');
  screen.show('running', { startedAt: 2 });
  click(control('Annotate'));
  drag([10, 20], [110, 80]);
  click(control('Send to Lead Chat'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({ kind: 'web', scrollY: 0 });
});

/** A connected page, one box drawn, Send pressed: the capture request the frame was asked for. */
function sendConnected() {
  const screen = renderPreview(false);
  screen.show('running', { startedAt: 1 });
  bridge({ type: 'ready', route: '/' });
  const post = vi.spyOn((el('iframe') as HTMLIFrameElement).contentWindow as Window, 'postMessage').mockImplementation(() => undefined);
  click(control('Annotate'));
  click(control('Draw box'));
  drag([10, 20], [110, 80]);
  click(control('Send to Lead Chat'));
  return { screen, request: () => post.mock.calls.at(-1)?.[0] as { type: string; id: string; pins: unknown[] } };
}
test('a connected page is asked for a live capture with the pins, and the answer rides along on preview.annotate', async () => {
  vi.useFakeTimers();
  const { screen, request } = sendConnected();
  expect(request()).toMatchObject({ type: 'capture', pins: [{ n: 1, rect: { x: 10, y: 20, width: 100, height: 60 } }] });
  expect(screen.calls('preview.annotate')).toHaveLength(0);
  bridge({ type: 'captured', id: request().id, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  await act(async () => undefined);
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({ kind: 'web', screenshotDataUrl: 'data:image/png;base64,iVBORw0KGgo=' });
  vi.useRealTimers();
});
test('without a usable live capture (null answer, or none within 3s) the annotation is sent without a screenshot', async () => {
  vi.useFakeTimers();
  const first = sendConnected();
  bridge({ type: 'captured', id: first.request().id, dataUrl: null });
  await act(async () => undefined);
  expect(first.screen.calls('preview.annotate').at(-1)?.call?.input).not.toHaveProperty('screenshotDataUrl');
  await first.screen.answer('preview.annotate');
  document.body.innerHTML = '';
  const second = sendConnected();
  await act(async () => void vi.advanceTimersByTime(3_000));
  expect(second.screen.calls('preview.annotate').at(-1)?.call?.input).not.toHaveProperty('screenshotDataUrl');
  vi.useRealTimers();
});

test('useDevBridge forwards hover and wheel and settles only the current pick once, even after a 120ms fallback', () => {
  vi.useFakeTimers();
  try {
    const onPick = vi.fn<(pick: BridgePick) => void>();
    const onPickMiss = vi.fn<(x: number, y: number) => void>();
    let controls: ReturnType<typeof useDevBridge> | undefined;
    let frameEl: HTMLIFrameElement | null = null;
    function Probe({ url }: { readonly url: string | null }) {
      const ref = useRef<HTMLIFrameElement>(null);
      controls = useDevBridge(ref, url, { onRoute: () => undefined, onError: () => undefined, onPick, onPickMiss });
      return <iframe ref={(node) => { ref.current = node; frameEl = node; }} title="Probe" />;
    }
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    act(() => root.render(<Probe url={`${ORIGIN}/`} />));
    const post = vi.spyOn(frameEl!.contentWindow as Window, 'postMessage').mockImplementation(() => undefined);
    const dispatch = (data: object, origin = ORIGIN, source: MessageEventSource | null = frameEl!.contentWindow) =>
      act(() => void window.dispatchEvent(new MessageEvent('message', { data: { __relayDevBridge: 1, ...data }, origin, source })));
    const requestPick = (x: number, y: number) => {
      controls!.pickAt(x, y);
      return (post.mock.calls.at(-1)?.[0] as { id: number }).id;
    };
    const hit = { type: 'pick', selector: '#ok', text: 'OK', rect: { x: 1, y: 2, width: 30, height: 20 } };

    controls!.hoverAt(42, 84);
    expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'hover', x: 42, y: 84 }, ORIGIN);
    controls!.hoverAt(-1, -1, true);
    expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'hover', x: -1, y: -1, clear: true }, ORIGIN);
    controls!.scrollBy(12, 240);
    expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'wheel', deltaX: 12, deltaY: 240 }, ORIGIN);

    // pick cancels fallback timer
    const hitId = requestPick(10, 20);
    expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'pickAt', id: expect.any(Number), x: 10, y: 20 }, ORIGIN);
    dispatch({ ...hit, id: hitId });
    act(() => void vi.advanceTimersByTime(150));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPickMiss).not.toHaveBeenCalled();

    // pickMiss from wrong origin is ignored; valid pickMiss cancels fallback timer and reports once
    const miss = { type: 'pickMiss', id: requestPick(30, 40), x: 30, y: 40 };
    dispatch(miss, 'http://evil.test');
    expect(onPickMiss).not.toHaveBeenCalled();
    dispatch(miss);
    expect(onPickMiss).toHaveBeenCalledWith(30, 40);
    act(() => void vi.advanceTimersByTime(150));
    expect(onPickMiss.mock.calls).toEqual([[30, 40]]);

    // A superseded reply cannot cancel the newer click's fallback.
    const superseded = requestPick(50, 60);
    const slow = requestPick(55, 66);
    dispatch({ ...hit, id: superseded });
    act(() => void vi.advanceTimersByTime(119));
    expect(onPickMiss).toHaveBeenCalledTimes(1);
    act(() => void vi.advanceTimersByTime(1));
    dispatch({ ...hit, id: slow });
    dispatch({ type: 'pickMiss', id: slow, x: 55, y: 66 });
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPickMiss.mock.calls).toEqual([[30, 40], [55, 66]]);

    // unmount clears a pending fallback timer
    controls!.pickAt(70, 80);
    act(() => root.unmount());
    act(() => void vi.advanceTimersByTime(200));
    expect(onPickMiss).toHaveBeenCalledTimes(2);

    // unbridged (no url) falls back immediately
    const unbridgedRoot = createRoot(document.body.appendChild(document.createElement('div')));
    act(() => unbridgedRoot.render(<Probe url={null} />));
    controls!.pickAt(9, 11);
    expect(onPickMiss.mock.calls).toEqual([[30, 40], [55, 66], [9, 11]]);
    act(() => unbridgedRoot.unmount());
  } finally {
    vi.useRealTimers();
  }
});

test('useAnnotation clamps 28×28 point pins, defaults pins to bug and selects the latest pin', () => {
  let state: Annotation | undefined;
  function Probe() {
    state = useAnnotation();
    return <div ref={state.surface} />;
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<Probe />));

  vi.spyOn(state!.surface.current!, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ width: 200, height: 100 }));
  act(() => state!.placePoint(100, 50));
  act(() => state!.placePoint(2, 1));
  act(() => state!.placePoint(199, 98));
  act(() => state!.addPick({ selector: '#btn', text: 'Go', rect: { x: 10, y: 20, width: 40, height: 24 } }));
  expect(state!.pins).toEqual([
    { n: 1, mode: 'box', rect: { x: 86, y: 36, width: 28, height: 28 }, selector: null, text: null, category: 'bug', note: '' },
    { n: 2, mode: 'box', rect: { x: 0, y: 0, width: 28, height: 28 }, selector: null, text: null, category: 'bug', note: '' },
    { n: 3, mode: 'box', rect: { x: 172, y: 72, width: 28, height: 28 }, selector: null, text: null, category: 'bug', note: '' },
    { n: 4, mode: 'element', rect: { x: 10, y: 20, width: 40, height: 24 }, selector: '#btn', text: 'Go', category: 'bug', note: '' },
  ]);
  expect(state!.selected).toBe(4);
  act(() => state!.select(2));
  expect(state!.selected).toBe(2);
  act(() => state!.select(null));
  expect(state!.selected).toBe(null);
  act(() => root.unmount());
});
