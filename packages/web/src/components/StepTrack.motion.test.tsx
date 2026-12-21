// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { S1StepTrack } from './StepTrack';

type TrackProps = Parameters<typeof S1StepTrack>[0];
const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.useRealTimers();
});

function mountTrack() {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  roots.push(root);
  const draw = (steps: TrackProps['steps'], loopBack?: TrackProps['loopBack']) =>
    act(() => root.render(<S1StepTrack steps={steps} loopBack={loopBack} />));
  return { container, draw };
}

test('stays static on initial mount even with passed connectors, done nodes, and an active loopBack', () => {
  const { container, draw } = mountTrack();
  draw(
    [
      { label: 'Build', state: 'done' },
      { label: 'Test', state: 'active' },
      { label: 'Review', state: 'done' },
      { label: 'Repair', state: 'looped' },
    ],
    { from: 3, to: 1 },
  );
  expect(container.querySelectorAll('.track-check-in')).toHaveLength(0);
  container.querySelectorAll<HTMLElement>('.track-connector-fill').forEach((el) => {
    expect(el.className).toContain('transition-none');
  });
  expect(container.querySelector('.track-loop-row')?.getAttribute('data-open')).toBe('true');
  expect(container.querySelector('.track-loop-mask')?.getAttribute('data-draw')).toBe('false');
  expect(container.querySelector('.track-loop-flow')?.getAttribute('data-active')).toBe('true');
  // The arrow scrolls with the nodes: it sits beside the list inside the one scrolling element.
  const list = container.querySelector('ol');
  expect(list?.parentElement?.contains(container.querySelector('svg'))).toBe(true);
});

test('advancing steps sweeps half-connectors right→left, pops checkmarks, preserves rapid transitions, and re-seeds on length change', () => {
  vi.useFakeTimers();
  const { container, draw } = mountTrack();
  draw([
    { label: 'Build', state: 'active' },
    { label: 'Test', state: 'pending' },
    { label: 'Merge', state: 'pending' },
  ]);

  // Step 0 completes → gap 0 right half starts at 0ms, left half chains at --track-sweep-half.
  draw([
    { label: 'Build', state: 'done' },
    { label: 'Test', state: 'active' },
    { label: 'Merge', state: 'pending' },
  ]);
  const nodes = container.querySelectorAll('[data-tone]');
  expect(nodes[0]?.className).toContain('track-check-in');
  expect(nodes[1]?.className).not.toContain('track-check-in');
  const fills = container.querySelectorAll<HTMLElement>('.track-connector-fill');
  expect(fills[0]?.getAttribute('data-connector')).toBe('right');
  expect(fills[0]?.style.transitionDelay).toBe('0ms');
  expect(fills[1]?.getAttribute('data-connector')).toBe('left');
  expect(fills[1]?.style.transitionDelay).toBe('var(--track-sweep-half)');
  expect(fills[2]?.className).toContain('transition-none');

  // Rapid completion of step 1 preserves step 0's pop until settle.
  draw([
    { label: 'Build', state: 'done' },
    { label: 'Test', state: 'done' },
    { label: 'Merge', state: 'active' },
  ]);
  expect(container.querySelectorAll('.track-check-in')).toHaveLength(2);

  act(() => { vi.advanceTimersByTime(480); });
  expect(container.querySelectorAll('.track-check-in')).toHaveLength(0);

  // Dynamic step insertion (length change) re-seeds silently with zero pops or sweeps.
  draw([
    { label: 'Build', state: 'done' },
    { label: 'Test', state: 'done' },
    { label: 'Repair', state: 'done' },
    { label: 'Merge', state: 'active' },
  ]);
  expect(container.querySelectorAll('.track-check-in')).toHaveLength(0);
  container.querySelectorAll<HTMLElement>('.track-connector-fill').forEach((el) => {
    expect(el.className).toContain('transition-none');
  });
});

test('ReturnArrow draws in on appear and target switch, flows only while target is active, and stays mounted while closing', () => {
  vi.useFakeTimers();
  const { container, draw } = mountTrack();
  const base = [
    { label: 'Build', state: 'done' as const },
    { label: 'Test', state: 'active' as const },
    { label: 'Review', state: 'done' as const },
    { label: 'Repair', state: 'looped' as const },
  ];
  draw(base);
  expect(container.querySelector('.track-loop-row')?.getAttribute('data-open')).toBe('false');
  expect(container.querySelector('.track-loop-flow')).toBeNull();

  // Appear: row opens, stroke draws in, dash flow active because target (1) is active.
  draw(base, { from: 3, to: 1 });
  expect(container.querySelector('.track-loop-row')?.getAttribute('data-open')).toBe('true');
  expect(container.querySelector('.track-loop-mask')?.getAttribute('data-draw')).toBe('true');
  expect(container.querySelector('.track-loop-flow')?.getAttribute('data-active')).toBe('true');

  // Target held → dash flow pauses immediately while arrow stays visible.
  draw([base[0]!, { label: 'Test', state: 'needs_user' }, base[2]!, base[3]!], { from: 3, to: 1 });
  expect(container.querySelector('.track-loop-flow')?.hasAttribute('data-active')).toBe(false);

  // Target done → dash flow remains paused.
  draw([base[0]!, { label: 'Test', state: 'done' }, base[2]!, base[3]!], { from: 3, to: 1 });
  expect(container.querySelector('.track-loop-flow')?.hasAttribute('data-active')).toBe(false);

  // Target switches to Review (active) → fresh draw-in and flow active again.
  act(() => { vi.advanceTimersByTime(480); });
  draw([base[0]!, { label: 'Test', state: 'done' }, { label: 'Review', state: 'active' }, base[3]!], { from: 3, to: 2 });
  expect(container.querySelector('.track-loop-mask')?.getAttribute('data-draw')).toBe('true');
  expect(container.querySelector('.track-loop-flow')?.getAttribute('data-active')).toBe('true');

  // Clear loopBack → row closes, arrow stays during exit, then unmounts after settle.
  draw([base[0]!, { label: 'Test', state: 'done' }, { label: 'Review', state: 'done' }, { label: 'Repair', state: 'done' }]);
  expect(container.querySelector('.track-loop-row')?.getAttribute('data-open')).toBe('false');
  expect(container.querySelector('.track-loop-flow')).not.toBeNull();
  expect(container.querySelector('.track-loop-flow')?.hasAttribute('data-active')).toBe(false);
  act(() => { vi.advanceTimersByTime(480); });
  expect(container.querySelector('.track-loop-flow')).toBeNull();
});
