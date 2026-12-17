// @vitest-environment jsdom
import { act, useRef } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../../transport/fake-wire';
import { CodeMinimap } from './CodeMinimap';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  unmountPages();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Example({ extraRows = 0 }: { extraRows?: number }) {
  const scroll = useRef<HTMLDivElement>(null);
  const end = { kind: 'context', text: '  end', newLine: 2, oldLine: 2 } as const;
  const syntax = new Map([[end, [{ content: end.text, color: 'gold', offset: 0 }]]]);
  return <>
    <div ref={scroll} id="code" />
    <CodeMinimap syntax={syntax} scroll={scroll} file={{
      path: 'a', oldPath: null, status: 'modified', binary: false, truncated: false, truncatedReason: null,
      additions: 1, deletions: 1, slices: [], hunks: [{
        header: '@@', oldStart: 1, newStart: 1, oldLines: 2 + extraRows, newLines: 2 + extraRows,
        lines: [{ kind: 'del', text: 'before', oldLine: 1, newLine: null },
          { kind: 'add', text: 'after', oldLine: null, newLine: 1 },
          end, ...Array.from({ length: extraRows }, (_, i) => ({ ...end, oldLine: i + 3, newLine: i + 3 }))],
      }],
    }} />
  </>;
}

function captureStrokes(height: number) {
  vi.spyOn(HTMLDivElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  vi.spyOn(HTMLDivElement.prototype, 'scrollHeight', 'get').mockReturnValue(400);
  const strokes: unknown[][] = [];
  const ctx = {
    fillStyle: '',
    fillRect(...coords: number[]) { strokes.push([this.fillStyle, ...coords]); },
  };
  vi.stubGlobal('devicePixelRatio', 2);
  const canvas = HTMLCanvasElement.prototype;
  vi.spyOn(canvas, 'clientWidth', 'get').mockReturnValue(80);
  vi.spyOn(canvas, 'clientHeight', 'get').mockImplementation(function (this: HTMLCanvasElement) {
    return Math.min(height, parseFloat(this.parentElement!.style.maxHeight));
  });
  vi.spyOn(canvas, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    this.style.setProperty('--add', 'green');
    this.style.setProperty('--del', 'red');
    return ctx as unknown as CanvasRenderingContext2D;
  });
  return strokes;
}

test('resize shows the map only beyond one pixel of overflow and releases its width again', () => {
  let height = 101;
  let resize: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe(element: Element) { if (element.id === 'code') resize = this.callback; }
    disconnect() {}
  });
  vi.spyOn(HTMLDivElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
  vi.spyOn(HTMLDivElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
  renderOnWire(<Example />);
  const pane = document.getElementById('code')!;
  expect(pane.nextElementSibling).toBeNull();
  height = 102;
  act(() => resize());
  expect(pane.nextElementSibling?.querySelector('canvas')).toBeTruthy();
  height = 100;
  act(() => resize());
  expect(pane.nextElementSibling).toBeNull();
});

test('first-line markers stay on the canvas with four rows per device pixel', () => {
  const strokes = captureStrokes(250);
  renderOnWire(<Example extraRows={1996} />);
  expect(strokes.filter(([, x]) => x === 152)).toEqual([['red', 152, 0, 8, 1], ['green', 152, 0, 8, 1]]);
});

test('overview aligns changes with code rows and syncs scroll, track clicks and off-center grabs', () => {
  const strokes = captureStrokes(100);
  renderOnWire(<Example extraRows={16} />);
  const pane = document.getElementById('code')!;
  const track = pane.nextElementSibling as HTMLElement;
  const slider = track.lastElementChild as HTMLElement;
  expect(track.querySelector('canvas')?.width).toBe(160);
  expect(strokes).toContainEqual(['red', 152, 6, 8, 6]);
  expect(strokes).toContainEqual(['green', 152, 12, 8, 6]);
  expect(strokes).toContainEqual(['gold', 8, 19, 6, 4]);
  strokes.length = 0;
  pane.scrollTop = 200;
  pane.dispatchEvent(new Event('scroll'));
  expect(strokes).toHaveLength(0);
  expect(slider.style.top).toBe('50%');
  expect(slider.style.height).toBe('25%');
  track.getBoundingClientRect = () => new DOMRect(0, 10, 80, parseFloat(track.style.maxHeight));
  slider.getBoundingClientRect = () => new DOMRect(0, 40, 80, 15);
  track.setPointerCapture = () => undefined;
  const pointer = (el: HTMLElement, type: string, clientY: number) =>
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY }));
  pointer(slider, 'pointerdown', 45);
  pointer(track, 'pointermove', 33);
  expect(pane.scrollTop).toBe(120);
  pointer(track, 'lostpointercapture', 45);
  pointer(track, 'pointermove', 10);
  expect(pane.scrollTop).toBe(120);
  pointer(track, 'pointerdown', 40);
  expect(pane.scrollTop).toBe(150);
});
