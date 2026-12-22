// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { EXIT_MS, ExitPresence, useIsOpen } from './presence';
import { Sheet, SheetContent, SheetTitle, useSheetSwipe } from './sheet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('style');
  delete (window as Partial<Window>).matchMedia;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setReducedMotion(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

function pointer(target: Element, type: string, { clientX = 0, clientY = 0 }: { clientX?: number; clientY?: number }) {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY }));
}

function stubRect(el: HTMLElement, width: number, height: number) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height, toJSON: () => ({}),
  });
}

function stubAnimationFinish(el: HTMLElement) {
  const finish = vi.fn();
  Object.defineProperty(el, 'getAnimations', {
    configurable: true,
    value: () => [{ finish }],
  });
  return finish;
}

function expectHidden(...nodes: HTMLElement[]) {
  for (const node of nodes) expect([node.style.visibility, node.style.opacity, node.style.animation]).toEqual(['hidden', '0', 'none']);
}

/** jsdom has no WAAPI: records each `animate` call and hands back a controllable handle. */
function stubWaapi(el: HTMLElement) {
  const calls: { frames: unknown; options: unknown; handle: { onfinish: (() => void) | null; cancel: () => void; finish: () => void } }[] = [];
  el.animate = ((frames: unknown, options: unknown) => {
    const handle = { onfinish: null, cancel: vi.fn(), finish: vi.fn() };
    calls.push({ frames, options, handle });
    return handle;
  }) as unknown as HTMLElement['animate'];
  return calls;
}

function SwipeSheet({
  edge,
  initialOpen = true,
  refuseClose = false,
  onOpenChange,
}: {
  readonly edge: 'bottom' | 'left';
  readonly initialOpen?: boolean;
  readonly refuseClose?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(initialOpen);
  const handleChange = (next: boolean) => {
    onOpenChange?.(next);
    if (!refuseClose) setOpen(next);
  };
  const swipe = useSheetSwipe(edge, handleChange);
  return (
    <Sheet open={open} onOpenChange={handleChange}>
      <SheetContent ref={swipe.contentRef} {...swipe.dragProps} side={edge} aria-describedby={undefined}>
        <div data-slot="sheet-inner">
          <div data-slot="sheet-head">
            <SheetTitle>Panel</SheetTitle>
          </div>
          <p>Body</p>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function mount(node: React.ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root?.render(node));
}

const content = () => document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
const overlay = () => document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]')!;
const head = () => document.querySelector<HTMLElement>('[data-slot="sheet-head"]')!;

test('a slow bottom-sheet drag needs >= 50% of rendered height (a flick under 32px never dismisses) and falls back to 160px when height is 0', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" onOpenChange={onOpenChange} />);

  stubRect(content(), 390, 400);

  // Fast flick under 50% (30px in 20ms) snaps back instead of dismissing
  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(20);
    pointer(head(), 'pointermove', { clientY: 130 });
    pointer(head(), 'pointerup', { clientY: 130 });
  });
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(content().style.transform).toBe('translate3d(0px, 0px, 0px)');
  expect(content().style.transition).toBe('transform var(--overlay-open) var(--ease-drawer-open)');

  // 199px of 400px (just under 50%) snaps back
  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(500);
    pointer(head(), 'pointermove', { clientY: 299 });
    pointer(head(), 'pointerup', { clientY: 299 });
  });
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(content().style.transform).toBe('translate3d(0px, 0px, 0px)');

  // Zero-height fallback uses FALLBACK_SHEET_EXTENT_PX * 0.5 = 160px
  stubRect(content(), 0, 0);
  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(500);
    pointer(head(), 'pointermove', { clientY: 259 });
    pointer(head(), 'pointerup', { clientY: 259 });
  });
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(content().style.transform).toBe('translate3d(0px, 0px, 0px)');

  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(500);
    pointer(head(), 'pointermove', { clientY: 260 });
    pointer(head(), 'pointerup', { clientY: 260 });
  });
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(content().style.transition).toBe('transform 110ms var(--ease-drawer-close)');
  expect(content().style.transform).toBe('translate3d(0px, 320px, 0px)');
  expect(overlay().style.transition).toBe('opacity 110ms var(--ease-drawer-close)');
  expect(overlay().style.opacity).toBe('0');

  act(() => vi.advanceTimersByTime(150));
  expect(onOpenChange).toHaveBeenCalledTimes(1);
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
  expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
});

test('bottom sheet release past 50% glides continuously from dragged offset to full height without resetting to 0 and suppresses close keyframe replay', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  document.documentElement.style.setProperty('--overlay-close', '200ms');
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" onOpenChange={onOpenChange} />);

  const el = content();
  const scrim = overlay();
  stubRect(el, 390, 400);

  const transforms: string[] = [];
  const rawSet = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'transform');
  vi.spyOn(el.style, 'transform', 'set').mockImplementation((value: string) => {
    transforms.push(value);
    rawSet?.set?.call(el.style, value);
  });

  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(200);
    pointer(head(), 'pointermove', { clientY: 340 }); // 240px = 60% of 400px -> 40% remaining = 80ms
  });
  transforms.length = 0;

  act(() => {
    pointer(head(), 'pointerup', { clientY: 340 });
  });
  // Never resets transform to 0px before transitioning to 400px (jsdom preserves shorthand `0` on set)
  expect(transforms).toEqual(['translate3d(0, 240px, 0)', 'translate3d(0, 400px, 0)']);
  expect(el.style.transition).toBe('transform 80ms var(--ease-drawer-close)');
  expect(scrim.style.transition).toBe('opacity 80ms var(--ease-drawer-close)');
  expect(scrim.style.opacity).toBe('0');
  expect(onOpenChange).not.toHaveBeenCalled();

  const animationsBeforeClose: string[] = [];
  onOpenChange.mockImplementation(() => {
    animationsBeforeClose.push(el.style.animation, scrim.style.animation);
  });

  // Completing via transitionend finalizes immediately and suppresses close keyframes before onOpenChange(false)
  act(() => {
    const ev = new Event('transitionend', { bubbles: true }) as TransitionEvent;
    Object.defineProperty(ev, 'propertyName', { value: 'transform' });
    el.dispatchEvent(ev);
  });
  expect(onOpenChange).toHaveBeenCalledTimes(1);
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
  expect(animationsBeforeClose).toEqual(['none', 'none']);
  expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
  expectHidden(el, scrim);
});

test('a tap on sheet body mid-glide cannot cancel the pending dismiss', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" onOpenChange={onOpenChange} />);
  stubRect(content(), 390, 400);
  const body = content().querySelector('p')!;

  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(200);
    pointer(head(), 'pointermove', { clientY: 300 });
    pointer(head(), 'pointerup', { clientY: 300 });
  });
  act(() => {
    vi.advanceTimersByTime(40);
    pointer(body, 'pointerdown', { clientY: 350 });
    pointer(body, 'pointerup', { clientY: 350 });
  });
  expect(onOpenChange).not.toHaveBeenCalled();

  act(() => vi.advanceTimersByTime(150));
  expect(onOpenChange).toHaveBeenCalledTimes(1);
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
  expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
});

/** A 400px-tall sheet dragged through `[msSinceLast, offset]` steps and released where the last step left it. */
function swipeDown(...steps: readonly (readonly [number, number])[]) {
  act(() => pointer(head(), 'pointerdown', { clientY: 100 }));
  for (const [ms, offset] of steps) {
    act(() => {
      vi.advanceTimersByTime(ms);
      pointer(head(), 'pointermove', { clientY: 100 + offset });
    });
  }
  act(() => pointer(head(), 'pointerup', { clientY: 100 + steps.at(-1)![1] }));
}

test.each([
  ['a single quick move', [[40, 80]]],
  ['a slow drag ending in a downward flick', [[600, 60], [200, 70], [20, 90], [20, 120]]],
] as const)('a bottom sheet under 50%% dismisses on %s', (_name, steps) => {
  vi.useFakeTimers();
  setReducedMotion(false);
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" onOpenChange={onOpenChange} />);
  stubRect(content(), 390, 400);
  swipeDown(...steps);
  act(() => vi.advanceTimersByTime(300));
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

test.each([
  ['a flick that reversed upward', [[200, 100], [20, 150], [20, 130]]],
  ['a finger that rested before lifting', [[20, 60], [20, 120], [300, 120]]],
] as const)('a bottom sheet under 50%% snaps back on %s', (_name, steps) => {
  vi.useFakeTimers();
  setReducedMotion(false);
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" onOpenChange={onOpenChange} />);
  stubRect(content(), 390, 400);
  swipeDown(...steps);
  act(() => vi.advanceTimersByTime(300));
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(content().style.transform).toBe('');
});

test('a fast flick shortens the exit glide to match its speed', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  mount(<SwipeSheet edge="bottom" />);
  stubRect(content(), 390, 400);
  swipeDown([20, 100]); // 5px/ms: 300px left would take 60ms, held at the 80ms floor (distance alone gives 165ms)
  expect(content().style.transition).toBe('transform 80ms var(--ease-drawer-close)');
});

test('left drawer keeps responsive horizontal flick dismiss and glides from release offset to -width', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="left" onOpenChange={onOpenChange} />);

  const el = content();
  const scrim = overlay();
  stubRect(el, 320, 844);

  act(() => {
    pointer(el, 'pointerdown', { clientX: 200 });
    vi.advanceTimersByTime(20);
    pointer(el, 'pointermove', { clientX: 168 }); // 32px flick (10% of width) -> 90% remaining = 198ms
    pointer(el, 'pointerup', { clientX: 168 });
  });
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(el.style.transition).toBe('transform 198ms var(--ease-drawer-close)');
  expect(el.style.transform).toBe('translate3d(-320px, 0px, 0px)');
  expect(scrim.style.transition).toBe('opacity 198ms var(--ease-drawer-close)');
  expect(scrim.style.opacity).toBe('0');

  act(() => vi.advanceTimersByTime(238));
  expect(onOpenChange).toHaveBeenCalledTimes(1);
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
  expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
});

test('controlled parent refusing close restores animations and snaps sheet and scrim back cleanly', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" refuseClose onOpenChange={onOpenChange} />);

  const el = content();
  const scrim = overlay();
  stubRect(el, 390, 400);
  const finishSheet = stubAnimationFinish(el);
  const nameAtFinish: string[] = [];
  finishSheet.mockImplementation(() => nameAtFinish.push(el.style.animation));
  const finishScrim = stubAnimationFinish(scrim);

  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(200);
    pointer(head(), 'pointermove', { clientY: 300 }); // 50% -> 110ms
    pointer(head(), 'pointerup', { clientY: 300 });
  });
  act(() => vi.advanceTimersByTime(150));
  expect(onOpenChange).toHaveBeenCalledTimes(1);
  expect(el.style.animation).toBe('none');
  expect(scrim.style.animation).toBe('none');

  act(() => vi.advanceTimersToNextFrame());
  expect(el.style.animation).toBe('');
  expect(scrim.style.animation).toBe('');
  expect(finishSheet).toHaveBeenCalled();
  expect(finishScrim).toHaveBeenCalled();
  // The restored keyframes are finished before the glide, so the open slide never replays.
  expect(nameAtFinish.at(-1)).toBe('');
  expect(el.style.transform).toBe('translate3d(0px, 0px, 0px)');
  expect(el.style.transition).toBe('transform var(--overlay-open) var(--ease-drawer-open)');
  expect(scrim.style.opacity).toBe('1');
  expect([el.style.visibility, el.style.opacity, scrim.style.visibility]).toEqual(['', '', '']);

  act(() => vi.advanceTimersByTime(280));
  expect(el.style.transform).toBe('');
  expect(el.style.transition).toBe('');
  expect(scrim.style.opacity).toBe('');
  expect(scrim.style.transition).toBe('');
});

test('reduced motion (--overlay-close: 0ms and prefers-reduced-motion: reduce) closes immediately with zero lingering timers or stuck styles', () => {
  vi.useFakeTimers();

  // Case 1: prefers-reduced-motion: reduce
  setReducedMotion(true);
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" onOpenChange={onOpenChange} />);
  const el1 = content();
  const scrim1 = overlay();
  stubRect(el1, 390, 400);
  const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
  const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
  const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame');

  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    pointer(head(), 'pointermove', { clientY: 300 });
    pointer(head(), 'pointerup', { clientY: 300 });
  });
  expect(onOpenChange).toHaveBeenCalledTimes(1);
  expect(onOpenChange).toHaveBeenLastCalledWith(false);
  expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
  expect(el1.style.transform).toBe('translate3d(0px, 400px, 0px)');
  expectHidden(el1, scrim1);
  // Only Radix's own 0ms focus-return timer may run; useSheetSwipe schedules no exit timer and cancels its guard rAF on unmount.
  expect(setTimeoutSpy.mock.calls.filter(([, delay]) => (delay ?? 0) > 0)).toEqual([]);
  for (const result of rafSpy.mock.results) {
    expect(cancelRafSpy).toHaveBeenCalledWith(result.value);
  }

  // Case 2: --overlay-close: 0ms with matchMedia false, including parent refusal recovery without lingering timers
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  setReducedMotion(false);
  setTimeoutSpy.mockClear();
  rafSpy.mockClear();
  document.documentElement.style.setProperty('--overlay-close', '0ms');
  document.documentElement.style.setProperty('--overlay-open', '0ms');
  const refused = vi.fn();
  mount(<SwipeSheet edge="bottom" refuseClose onOpenChange={refused} />);
  const el2 = content();
  const scrim2 = overlay();
  stubRect(el2, 390, 400);
  const timersBeforeRefusal = vi.getTimerCount();

  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    pointer(head(), 'pointermove', { clientY: 300 });
    pointer(head(), 'pointerup', { clientY: 300 });
  });
  expect(refused).toHaveBeenCalledTimes(1);
  expect(setTimeoutSpy.mock.calls.filter(([, delay]) => (delay ?? 0) > 0)).toEqual([]);
  act(() => vi.advanceTimersToNextFrame());
  expect(el2.style.transform).toBe('');
  expect(el2.style.transition).toBe('');
  expect(el2.style.animation).toBe('');
  expect(scrim2.style.opacity).toBe('');
  expect(scrim2.style.transition).toBe('');
  expect(scrim2.style.animation).toBe('');
  expect(vi.getTimerCount()).toBeLessThanOrEqual(timersBeforeRefusal);
});

test('with WAAPI, release glides run from the dragged offset without layout reads, and are cancelled cleanly', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  document.documentElement.style.setProperty('--ease-drawer-close', 'cubic-bezier(0.4, 0, 1, 1)');
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" onOpenChange={onOpenChange} />);
  const el = content();
  const scrim = overlay();
  stubRect(el, 390, 400);
  const sheetCalls = stubWaapi(el);
  const scrimCalls = stubWaapi(scrim);

  act(() => pointer(head(), 'pointerdown', { clientY: 100 }));
  const reads = vi.mocked(el.getBoundingClientRect);
  reads.mockClear();
  act(() => {
    pointer(head(), 'pointermove', { clientY: 150 });
    pointer(head(), 'pointermove', { clientY: 200 });
  });
  expect(reads).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(500));
  act(() => pointer(head(), 'pointerup', { clientY: 200 }));
  expect(sheetCalls[0]!.frames).toEqual([{ transform: 'translate3d(0px, 100px, 0px)' }, { transform: 'translate3d(0, 0, 0)' }]);
  expect(sheetCalls[0]!.options).toMatchObject({ duration: 260, fill: 'forwards' });
  act(() => sheetCalls[0]!.handle.onfinish?.());
  expect(sheetCalls[0]!.handle.cancel).toHaveBeenCalled();
  expect(el.style.transform).toBe('');

  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(500);
    pointer(head(), 'pointermove', { clientY: 340 });
    pointer(head(), 'pointerup', { clientY: 340 });
  });
  expect(sheetCalls[1]!.frames).toEqual([{ transform: 'translate3d(0px, 240px, 0px)' }, { transform: 'translate3d(0, 400px, 0)' }]);
  expect(sheetCalls[1]!.options).toEqual({ duration: 88, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' });
  expect(scrimCalls[1]!.frames).toEqual([{ opacity: '0.4' }, { opacity: '0' }]);
  act(() => sheetCalls[1]!.handle.onfinish?.());
  expect(onOpenChange).toHaveBeenCalledTimes(1);
  expect(scrimCalls[1]!.handle.cancel).toHaveBeenCalled();
  expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
  expectHidden(el, scrim);
});

test('an accepted close stays hidden when the next frame runs before React would commit it on its own', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  const onOpenChange = vi.fn();
  mount(<SwipeSheet edge="bottom" onOpenChange={onOpenChange} />);
  const el = content();
  const scrim = overlay();
  stubRect(el, 390, 400);
  const glides = stubWaapi(el);
  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    pointer(head(), 'pointermove', { clientY: 340 });
    pointer(head(), 'pointerup', { clientY: 340 });
  });

  // Outside act() React schedules commits as it does in a browser: after this task, so after the frame below.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  glides[0]!.handle.onfinish?.();
  vi.advanceTimersToNextFrame();
  expect(onOpenChange).toHaveBeenCalledTimes(1);
  expect(glides).toHaveLength(1);
  expect(el.isConnected).toBe(false);
  expectHidden(el, scrim);
});

test('a swipe fades the content with the finger, out with the dismiss and back to full on a snap back', () => {
  vi.useFakeTimers();
  setReducedMotion(false);
  mount(<SwipeSheet edge="bottom" />);
  stubRect(content(), 390, 400);
  const inner = () => document.querySelector<HTMLElement>('[data-slot="sheet-inner"]')!;
  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    vi.advanceTimersByTime(500);
    pointer(head(), 'pointermove', { clientY: 200 });
  });
  expect(inner().style.opacity).toBe('0.775');
  act(() => pointer(head(), 'pointerup', { clientY: 200 }));
  expect(inner().style.opacity).toBe('1');
  act(() => vi.advanceTimersByTime(300));
  expect(inner().style.opacity).toBe('');
  act(() => {
    pointer(head(), 'pointerdown', { clientY: 100 });
    pointer(head(), 'pointermove', { clientY: 340 });
    pointer(head(), 'pointerup', { clientY: 340 });
  });
  expect(inner().style.opacity).toBe('0.1');
});

test('ExitPresence keeps a drawer mounted, closed, with its last value while it leaves, then lets it go and reopens afresh', () => {
  vi.useFakeTimers();
  let mounts = 0;
  let show: (value: string | null) => void = () => undefined;
  function Probe({ value }: { readonly value: string }) {
    const open = useIsOpen(true);
    const [opening] = useState(() => (mounts += 1));
    return <output>{`${value} ${open ? 'open' : 'closed'} ${opening}`}</output>;
  }
  function Host() {
    const [value, setValue] = useState<string | null>('a');
    show = setValue;
    return <ExitPresence value={value}>{(shown) => <Probe value={shown} />}</ExitPresence>;
  }
  mount(<Host />);
  const shown = () => document.querySelector('output')?.textContent;
  act(() => show(null));
  expect(shown()).toBe('a closed 1');
  act(() => show('a'));
  expect(shown()).toBe('a open 2');
  act(() => show(null));
  act(() => vi.advanceTimersByTime(EXIT_MS));
  expect(shown()).toBeUndefined();
});
