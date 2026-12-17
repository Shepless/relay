// @vitest-environment jsdom
import { useRef } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../../transport/fake-wire';
import { CodeMinimap } from './CodeMinimap';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(unmountPages);

function Example() {
  const scroll = useRef<HTMLDivElement>(null);
  return <>
    <div ref={scroll} id="code" />
    <CodeMinimap scroll={scroll} file={{
      path: 'a', oldPath: null, status: 'modified', binary: false, truncated: false, truncatedReason: null,
      additions: 1, deletions: 1, slices: [], hunks: [{
        header: '@@', oldStart: 1, newStart: 1, oldLines: 2, newLines: 2,
        lines: [{ kind: 'del', text: 'before', oldLine: 1, newLine: null },
          { kind: 'add', text: 'after', oldLine: null, newLine: 1 },
          { kind: 'context', text: '  end', newLine: 2, oldLine: 2 }],
      }],
    }} />
  </>;
}

test('overview aligns changes with code rows and syncs scroll, track clicks and off-center grabs', () => {
  renderOnWire(<Example />);
  const pane = document.getElementById('code')!;
  const track = pane.nextElementSibling as HTMLElement;
  const slider = track.lastElementChild as HTMLElement;
  expect(track.querySelector('.text-del path:last-child')?.getAttribute('d')).toBe('M76 1.5h4');
  expect(track.querySelector('.text-add path:last-child')?.getAttribute('d')).toBe('M76 2.5h4');
  Object.defineProperties(pane, { clientHeight: { value: 100 }, scrollHeight: { value: 400 } });
  pane.scrollTop = 200;
  pane.dispatchEvent(new Event('scroll'));
  expect(slider.style.top).toBe('50%');
  expect(slider.style.height).toBe('25%');
  track.getBoundingClientRect = () => new DOMRect(0, 10, 80, 100);
  slider.getBoundingClientRect = () => new DOMRect(0, 60, 80, 25);
  track.setPointerCapture = () => undefined;
  const pointer = (el: HTMLElement, type: string, clientY: number) =>
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY }));
  pointer(slider, 'pointerdown', 65);
  pointer(track, 'pointermove', 45);
  expect(pane.scrollTop).toBe(120);
  pointer(track, 'lostpointercapture', 45);
  pointer(track, 'pointermove', 10);
  expect(pane.scrollTop).toBe(120);
  pointer(track, 'pointerdown', 60);
  expect(pane.scrollTop).toBe(150);
});
