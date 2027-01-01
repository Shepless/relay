// @vitest-environment jsdom
import { AgentScopeProvider } from '../agent-scope';
import { ADAPTER_CAPABILITIES, type SessionId, type PreviewConfig } from '@relay-v3/contract';
import { act, Profiler, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { AppShell } from '../../layouts/AppShell';
import { parseHash } from '../../layouts/nav';
import { PreviewPane } from './PreviewPane';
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
function renderPreview(phone: boolean, onRender?: () => void, sessionId?: SessionId) {
  if (phone) (window as { matchMedia?: unknown }).matchMedia = (query: string) => ({ matches: query === BELOW_MD, addEventListener() {}, removeEventListener() {} });
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  const frames: FrameScheduler = { request: () => 1, cancel: () => undefined };
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), { frames, timer: () => () => undefined });
  act(() => events?.opened());
  const screen = sessionId ? <AgentScopeProvider kind="workspace" projectId="p-a" sessionId={sessionId} targetPath="/pair" draftToAgent={vi.fn()}><PreviewPane /></AgentScopeProvider> : <Preview projectId="p-a" />;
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
  return { show, calls, answer, fail, sent };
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
    const field = el(`textarea[aria-label="${label}"], input[aria-label="${label}"]`);
    const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const press = (element: HTMLElement, key: string, shiftKey = false) =>
  act(() => void element.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })));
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
test('desktop: unified click-or-drag surface picks via pickAt or draws a box, popover edits/collapses/removes, pill sends route and errors', async () => {
  const screen = renderPreview(false);
  screen.show('running');
  const post = vi.spyOn((el('iframe') as HTMLIFrameElement).contentWindow as Window, 'postMessage');
  bridge({ type: 'route', route: '/billing', scrollY: 0 });
  bridge({ type: 'scroll', scrollY: 240.6 });
  bridge({ type: 'console', level: 'error', message: 'TypeError: amount' });
  bridge({ type: 'network', method: 'POST', url: '/api/pay', status: 500 });
  click(control('Annotate'));
  expect(document.querySelector('aside[aria-label="Annotations"]')).toBeNull();
  expect(el('[role="toolbar"][aria-label="Feedback"]').textContent).toContain('Click an element or drag a box');
  expect(el('[data-annotate-capture]').className).toContain('cursor-crosshair');
  expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'picker', enabled: false }, ORIGIN);

  // Hover and wheel forward to the Dev Bridge while idle on the capture surface.
  pointer('pointermove', 45, 55);
  expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'hover', x: 45, y: 55 }, ORIGIN);
  act(() => void el('[data-annotate-capture]').dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: 0, deltaY: 120 })));
  expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'wheel', deltaX: 0, deltaY: 120 }, ORIGIN);

  // Click (< 8px) requests pickAt; reply places an element pin without hanging selector badges.
  drag([5, 5], [8, 8]);
  const pickReq = post.mock.calls.at(-1)?.[0] as { type: string; id: number; x: number; y: number };
  expect(pickReq).toMatchObject({ type: 'pickAt', x: 8, y: 8 });
  bridge({ type: 'pick', id: pickReq.id, selector: 'header > .nav-cta', text: 'Upgrade', rect: { x: 100.4, y: -3, width: 90, height: 32 } });
  const picked = el('button[aria-label^="Pin 1"]').parentElement as HTMLElement;
  expect([picked.style.top, picked.style.height]).toEqual(['0px', '29px']); // clipped at the top edge
  expect(el('[data-annotate-surface]').textContent).not.toContain('header > .nav-cta');

  // Drag (>= 8px) places a box pin without hanging dimension badges and opens its 280px floating popover.
  drag([10, 20], [130, 100]);
  expect(el('[data-annotate-surface]').textContent).not.toContain('120 × 80');
  expect(document.querySelectorAll('button[aria-label^="Pin "]')).toHaveLength(2);
  const pop = el('[role="dialog"][aria-label="Feedback 2"]');
  expect(pop.className).toContain('bg-composer');
  typeNote('Feedback for pin 2', 'plans grid is cramped');
  press(el('textarea[aria-label="Feedback for pin 2"]'), 'Enter', true); // Shift+Enter keeps popover open
  expect(document.querySelector('[role="dialog"][aria-label="Feedback 2"]')).not.toBeNull();
  press(el('textarea[aria-label="Feedback for pin 2"]'), 'Enter'); // Enter collapses popover
  expect(document.querySelector('[role="dialog"][aria-label="Feedback 2"]')).toBeNull();

  // Reopen pin 1 and remove it; pin 2 renumbers to 1.
  click(el('button[aria-label="Pin 1"]'));
  click(control('Remove pin 1'));
  expect(document.querySelectorAll('button[aria-label^="Pin "]')).toHaveLength(1);
  click(el('button[aria-label="Pin 1"]'));
  expect((el('textarea[aria-label="Feedback for pin 1"]') as HTMLTextAreaElement).value).toBe('plans grid is cramped');
  // Escape collapses the open pin first, leaving the feedback surface open.
  press(el('textarea[aria-label="Feedback for pin 1"]'), 'Escape');
  expect(document.querySelector('[role="dialog"][aria-label="Feedback 1"]')).toBeNull();
  expect(document.querySelector('[data-annotate-surface]')).not.toBeNull();

  const bar = el('[role="toolbar"][aria-label="Feedback"]');
  expect(bar.textContent).toContain('1 note');
  expect(bar.textContent).toContain('2 errors attached');

  vi.spyOn(el('[data-annotate-surface]'), 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ width: 120.4, height: 640 }));
  click(control('Send to Lead'));
  bridge({ type: 'captured', id: (post.mock.calls.at(-1)?.[0] as { id: string }).id, dataUrl: null });
  await act(async () => undefined);
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({
    kind: 'web',
    route: '/billing',
    scrollY: 241,
    viewport: { width: 120, height: 640 },
    target: null,
    pins: [{ n: 1, mode: 'box', category: 'bug', note: 'plans grid is cramped', selector: null, rect: { x: 10, y: 20, width: 120, height: 80 } }],
    consoleErrors: ['TypeError: amount'],
    networkErrors: ['POST /api/pay 500'],
  });
  await screen.answer('preview.annotate');
  expect(document.querySelector('[data-annotate-surface]')).toBeNull(); // sent: the session ends
  expect(post).toHaveBeenLastCalledWith({ __relayDevBridge: 1, type: 'hover', x: -1, y: -1, clear: true }, ORIGIN);
});

test('without a Dev Bridge clicks drop point pins immediately; Feedback is off unless running; Escape exits when no pin is open', async () => {
  const screen = renderPreview(false);
  screen.show('stopped');
  expect((control('Annotate') as HTMLButtonElement).disabled).toBe(true);
  screen.show('running');
  click(control('Annotate'));
  drag([10, 10], [12, 11]); // < 8px click without bridge drops a point pin immediately
  expect(document.querySelectorAll('button[aria-label^="Pin "]')).toHaveLength(1);
  drag([0, 0], [50, 40]);
  click(control('Send to Lead'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({
    kind: 'web',
    route: '/',
    scrollY: 0,
    consoleErrors: [],
    networkErrors: [],
    pins: [{ n: 1, mode: 'box', rect: { width: 28, height: 28 } }, { n: 2, mode: 'box', rect: { x: 0, y: 0, width: 50, height: 40 } }],
  });
  await screen.fail('preview.annotate', 'Lead is busy');
  expect(el('[role="alert"]').textContent).toContain('Something went wrong on Relay’s side.');
  click(control('Pause feedback')); // a failed send does not follow the owner into the next session
  click(control('Annotate, 2 saved pins'));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  drag([0, 0], [50, 40]);
  click(control('Send to Lead'));
  click(control('Pause feedback'));
  click(control('Annotate, 3 saved pins'));
  await screen.answer('preview.annotate'); // the answer for the session already left does not close this one
  expect(document.querySelector('[data-annotate-surface]')).not.toBeNull();
  press(document.body, 'Escape');
  expect(document.querySelector('[data-annotate-surface]')).toBeNull();
});
test('phone: no FullScreenStage takeover; slim docked composer bar, pill switcher for 2+ pins, and floating Send pill', async () => {
  const screen = renderPreview(true);
  screen.show('running');
  click(control('Feedback'));
  expect(document.querySelector('[role="dialog"][aria-label="Annotate"]')).toBeNull();
  expect(document.querySelector('aside[aria-label="Annotations"]')).toBeNull();
  expect(el('[role="toolbar"][aria-label="Feedback"]').textContent).toContain('Tap an element or drag a box');

  drag([20, 30], [220, 260]);
  const dock = el('[role="dialog"][aria-label="Feedback 1"]');
  expect(dock.className).toContain('bg-composer');
  expect(dock.getAttribute('aria-modal')).toBe('false');
  expect(document.querySelector('[role="group"][aria-label="Pins"]')).toBeNull(); // hidden for 1 pin
  typeNote('Feedback for pin 1', 'wording');

  drag([40, 40], [180, 120]);
  expect(document.querySelector('[role="group"][aria-label="Pins"]')).not.toBeNull(); // shown for 2+ pins
  expect(el('[role="dialog"][aria-label="Feedback 2"]')).not.toBeNull();
  click(control('Done'));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(el('[role="toolbar"][aria-label="Feedback"]').textContent).toContain('2 notes');

  // Tapping pin 1 reopens the dock; Escape collapses it first, then exits feedback mode.
  click(el('button[aria-label="Pin 1"]'));
  expect((el('input[aria-label="Feedback for pin 1"]') as HTMLInputElement).value).toBe('wording');
  press(document.body, 'Escape');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('[data-annotate-surface]')).not.toBeNull();

  click(control('Send to Lead'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({
    kind: 'web',
    pins: [{ n: 1, category: 'bug', note: 'wording' }, { n: 2, category: 'bug', note: '' }],
  });
  await screen.answer('preview.annotate');
  expect(document.querySelector('[data-annotate-surface]')).toBeNull();

  click(control('Feedback'));
  press(document.body, 'Escape');
  expect(document.querySelector('[data-annotate-surface]')).toBeNull();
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
  click(control('Send to Lead'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({ kind: 'web', scrollY: 413 });
  await screen.answer('preview.annotate');
  screen.show('running', { startedAt: 2 });
  click(control('Annotate'));
  drag([10, 20], [110, 80]);
  click(control('Send to Lead'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({ kind: 'web', scrollY: 0 });
});

/** A connected page, one box drawn, Send pressed: the capture request the frame was asked for. */
function sendConnected() {
  const screen = renderPreview(false);
  screen.show('running', { startedAt: 1 });
  bridge({ type: 'ready', route: '/' });
  const post = vi.spyOn((el('iframe') as HTMLIFrameElement).contentWindow as Window, 'postMessage').mockImplementation(() => undefined);
  click(control('Annotate'));
  drag([10, 20], [110, 80]);
  click(control('Send to Lead'));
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

test('workspace feedback and logs follow the isolated worktree preview', async () => {
  const sessionId = '3f0a1c52-7b1e-4c1d-9a55-0d2f6e8b1a10' as SessionId;
  const screen = renderPreview(true, undefined, sessionId);
  const target = { path: '/pair', branch: 'pair/sign-in' };
  const targets = [{ path: '/main', branch: 'main' }, target];
  expect(screen.sent.find((entry) => entry.view)?.view).toEqual({ name: 'preview', projectId: 'p-a', sessionId });
  screen.show('stopped', { targets });
  expect(screen.calls('preview.control').map((entry) => entry.call?.input)).toEqual([{ action: 'start', target, sessionId }]);
  screen.show('running', { targets, target });
  expect(el('iframe').getAttribute('src')).toBe(ORIGIN + '/');
  click(control('Annotate'));
  drag([0, 0], [50, 40]);
  click(control('Done'));
  click(control('Send to prototype'));
  expect(screen.calls('preview.annotate').at(-1)?.call?.input).toMatchObject({ kind: 'web', sessionId, target: target.branch, pins: [{ n: 1 }] });
  await screen.answer('preview.annotate');
  expect(document.body.textContent).toContain('Feedback sent to this prototype');
  press(el('[aria-label="More preview actions"]'), 'Enter');
  click(Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === 'Logs') as HTMLElement);
  expect(screen.sent.findLast((entry) => entry.type === 'stream.sub')).toMatchObject({ stream: { name: 'previewLog', sessionId } });
});

test('pausing keeps pins behind a count badge; Clear and a new page drop them', () => {
  const screen = renderPreview(false);
  screen.show('running', { startedAt: 1 });
  click(control('Annotate'));
  drag([10, 20], [110, 80]);
  click(control('Pause feedback'));
  expect(document.querySelector('[data-annotate-surface]')).toBeNull();
  expect(control('Annotate, 1 saved pin').textContent).toBe('Annotate1');
  click(control('Annotate, 1 saved pin'));
  expect(document.querySelectorAll('button[aria-label^="Pin "]')).toHaveLength(1);

  click(control('Clear'));
  expect(document.querySelectorAll('button[aria-label^="Pin "]')).toHaveLength(0);
  drag([10, 20], [110, 80]);
  click(control('Pause feedback'));
  screen.show('running', { startedAt: 2 });
  expect(control('Annotate').textContent).toBe('Annotate');
  click(control('Annotate'));
  expect(document.querySelectorAll('button[aria-label^="Pin "]')).toHaveLength(0);
});

test('phone: pins sent just before pausing are dropped once the send succeeds', async () => {
  const screen = renderPreview(true);
  screen.show('running');
  click(control('Feedback'));
  drag([10, 20], [110, 80]);
  click(control('Done'));
  click(control('Send to Lead'));
  click(control('Pause feedback'));
  expect(control('Feedback, 1 saved pin').textContent).toBe('1');
  await screen.answer('preview.annotate');
  expect(control('Feedback').textContent).toBe('');
});
