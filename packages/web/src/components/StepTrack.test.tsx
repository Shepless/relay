// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { S1StepTrack } from './StepTrack';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test('a dashed return follows measured centers on resize and moves its upward tip as work advances', () => {
  let resize: () => void = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  const draw = (to: number) => act(() => root.render(<S1StepTrack steps={[
    { label: 'Build', state: to === 0 ? 'active' : 'done' }, { label: 'Test', state: to === 1 ? 'active' : 'pending' },
    { label: 'Gate', state: 'looped' },
  ]} loopBack={{ from: 2, to }} />));
  try {
    draw(0);
    host.querySelectorAll('[data-tone]').forEach((node, index) => {
      node.getBoundingClientRect = () => new DOMRect(50 * index, 0, 16, 16);
    });
    resize();
    expect(host.querySelector('path[stroke-dasharray][stroke="var(--warning)"]')?.getAttribute('d')).toMatch(/^M108 .*Q8 14 8 8 V5$/);
    expect(host.querySelector('polygon')?.getAttribute('points')).toBe('8,0 4,6 12,6');
    expect(host.querySelector('[data-tone="looped"] + span')?.className).toContain('text-muted-foreground');
    draw(1);
    expect(host.querySelector('polygon')?.getAttribute('points')).toBe('58,0 54,6 62,6');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
