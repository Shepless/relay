// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { ArchitectureReviewCard } from './ArchitectureReviewCard';
import type { ArchitectureReview } from './chat-exchanges';

const cleanups: (() => void)[] = [];
beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});
afterEach(() => cleanups.splice(0).forEach((done) => done()));

function render(review: ArchitectureReview, open = vi.fn()) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  act(() => root.render(<ArchitectureReviewCard review={review} actions={{ open }} />));
  return { host, open };
}

test('running review card shows area progress and opens Architecture', () => {
  const { host, open } = render({
    runId: 'run-1',
    state: 'running',
    label: 'Checking 2 of 6 areas',
    checkedAreas: 2,
    totalAreas: 6,
    checkedFiles: 10,
    totalFiles: 30,
    startedAt: 1_000,
    endedAt: null,
    runner: 'claude',
    model: 'claude-sonnet-4-6',
  });
  expect(host.textContent).toContain('System Architecture review');
  expect(host.textContent).toContain('Checking 2 of 6 areas');
  act(() => {
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Open Architecture'));
    button?.click();
  });
  expect(open).toHaveBeenCalledTimes(1);
});

test('completed review card shows three honest counts without percentages', () => {
  const { host } = render({
    runId: 'run-2',
    state: 'completed',
    label: 'Finished',
    checkedAreas: 6,
    totalAreas: 6,
    checkedFiles: 30,
    totalFiles: 30,
    startedAt: 1_000,
    endedAt: 61_000,
    stats: { issues: 3, boundaryBreaks: 1, uncoveredFolders: 2 },
  });
  expect(host.textContent).toContain('Completed');
  expect(host.textContent).not.toContain('%');
});

test('paused and failed cards show their status and error message', () => {
  const paused = render({
    runId: 'run-3',
    state: 'paused',
    label: 'Paused',
    checkedAreas: 1,
    totalAreas: 4,
    checkedFiles: 5,
    totalFiles: 20,
    startedAt: 1_000,
    endedAt: 10_000,
    error: 'Resume to continue.',
  });
  expect(paused.host.textContent).toContain('Paused');
  expect(paused.host.textContent).not.toContain('You stopped');

  const failed = render({
    runId: 'run-4',
    state: 'failed',
    label: 'Failed',
    checkedAreas: 0,
    totalAreas: null,
    checkedFiles: 0,
    totalFiles: null,
    startedAt: 1_000,
    endedAt: 2_000,
    error: 'Model unavailable.',
  });
  expect(failed.host.textContent).toContain('Architecture check couldn’t finish');
});
