// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { clampZoom, pinchStep, useZoomPan, wheelZoomFactor, zoomAroundPoint, ZoomPanControls, ZoomPanSurface } from './ZoomPanSurface';

afterEach(unmountPages);

test('clampZoom preserves values in range and stops at both limits', () => {
  expect(clampZoom(0.1)).toBe(0.25);
  expect(clampZoom(1.5)).toBe(1.5);
  expect(clampZoom(10)).toBe(8);
});

test('wheel scales small movements gently and caps each direction at one notch across units', () => {
  expect(wheelZoomFactor(0)).toBe(1);
  expect(wheelZoomFactor(-1)).toBeGreaterThan(1);
  expect(wheelZoomFactor(-1)).toBeLessThan(1.002);
  for (const [delta, mode] of [[100, 0], [10000, 0], [3, 1], [1, 2]] as const) {
    expect(wheelZoomFactor(-delta, mode)).toBeCloseTo(1.12);
    expect(wheelZoomFactor(delta, mode)).toBeCloseTo(1 / 1.12);
  }
  expect(wheelZoomFactor(1, 1)).toBeGreaterThan(wheelZoomFactor(3, 1));
});

test('both zoom limits preserve the content point under the cursor after panning', () => {
  const view = { zoom: 2, pan: { x: 10, y: -10 } };
  const anchor = { x: 50, y: 30 };
  expect(zoomAroundPoint(view, 100, anchor)).toEqual({ zoom: 8, pan: { x: -110, y: -130 } });
  expect(zoomAroundPoint(view, 0, anchor)).toEqual({ zoom: 0.25, pan: { x: 45, y: 25 } });
});

test('a moving pinch carries the old midpoint to the new one even at maximum zoom', () => {
  const a = { x: 10, y: 20 };
  const b = { x: 30, y: 20 };
  const view = { zoom: 8, pan: { x: 0, y: 0 } };
  expect(pinchStep(view, a, b, a, { x: 50, y: 40 })).toEqual({ zoom: 8, pan: { x: 10, y: 10 } });
  expect(pinchStep(view, a, a, a, b).zoom).toBe(8);
});

function Viewer({ floating }: { floating: boolean }) {
  const controller = useZoomPan();
  return (
    <>
      {!floating && <ZoomPanControls controller={controller} />}
      <ZoomPanSurface controller={controller} floatingControls={floating}>
        <output>{controller.pan.x},{controller.pan.y}</output>
      </ZoomPanSurface>
    </>
  );
}

function mount(floating = false) {
  act(() => pageRoot().render(<Viewer floating={floating} />));
  const content = document.querySelector('output')!;
  const pointer = (type: string, pointerId: number, clientX: number, clientY: number) => {
    act(() => void content.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, clientX, clientY, pointerType: 'touch' })));
  };
  const click = (name: string) => act(() => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click());
  return { content, pointer, click, controls: document.querySelector('[aria-label="Zoom"]')! };
}

test.each([
  { button: 'Zoom in', limit: '800%', first: 2, second: 1 },
  { button: 'Zoom out', limit: '25%', first: 1, second: 2 },
])('two fingers moving together pan without changing zoom at $limit', ({ button, limit, first, second }) => {
  const { pointer, content, controls, click } = mount();
  for (let i = 0; i < 10; i++) click(button);
  expect(controls.textContent).toBe(limit);
  pointer('pointerdown', 1, 100, 20);
  pointer('pointerdown', 2, 200, 20);
  pointer('pointermove', first, first * 100 + 20, 20);
  pointer('pointermove', second, second * 100 + 20, 20);
  expect(controls.textContent).toBe(limit);
  expect(content.textContent).toBe('20,0');
});

test('pinch, continue dragging with one finger, cancel and reset from the floating toolbar', () => {
  const { pointer, content, controls, click } = mount(true);
  pointer('pointerdown', 1, 10, 20);
  pointer('pointerdown', 2, 30, 20);
  pointer('pointermove', 2, 50, 20);
  expect(controls.textContent).toBe('200%');
  expect(content.textContent).toBe('-10,-20');
  pointer('pointerup', 2, 50, 20);
  pointer('pointermove', 1, 15, 40);
  pointer('pointercancel', 1, 15, 40);
  pointer('pointermove', 1, 50, 60);
  expect(content.textContent).toBe('-5,0');
  click('Reset');
  expect(controls.textContent).toBe('100%');
  expect(content.textContent).toBe('0,0');
});

test('wheel prevents page scroll and shares cursor-anchored zoom with header controls', () => {
  const { content, controls, click } = mount();
  const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -3, deltaMode: 1, clientX: 100, clientY: 50 });
  act(() => void content.dispatchEvent(wheel));
  expect(wheel.defaultPrevented).toBe(true);
  expect(controls.textContent).toBe('112%');
  const [x, y] = content.textContent!.split(',').map(Number);
  expect(x).toBeCloseTo(-12);
  expect(y).toBeCloseTo(-6);
  click('Zoom in');
  expect(controls.textContent).toBe('140%');
  click('Zoom out');
  expect(controls.textContent).toBe('112%');
});
