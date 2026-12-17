// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { XL_UP } from '../ui/use-media-query';
import { LeadActivity, LeadRail } from './LeadRail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  unmountPages();
  vi.unstubAllGlobals();
  localStorage.removeItem('relay.leadRail.width');
});

const noop = () => undefined;
const props = { projectId: 'p', needs: [], runningAgents: [], leadChats: [],
  onOpenSlice: noop, onOpenAgent: noop, onOpenChat: noop, onOpenPlaybook: noop };

function mountRail() {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === XL_UP, addEventListener: noop, removeEventListener: noop }));
  return renderOnWire(<LeadRail {...props} />);
}

function dock() {
  mountRail();
  return document.querySelector<HTMLElement>('aside[aria-label="Lead panel"]')!;
}

test('the pill inspector follows the viewport and restores its tab and width after expanding and collapsing', () => {
  vi.stubGlobal('innerWidth', 1400);
  const rail = dock();
  const tabs = rail.querySelector('[aria-label="Inspector"]')!;
  expect(rail.parentElement?.classList.contains('bg-background')).toBe(true);
  expect(tabs.className).toContain('rounded-full');
  expect(tabs.className).toContain('bg-track');
  expect(tabs.querySelector('[data-state="on"]')?.className).toContain('data-[state=on]:bg-selected');
  expect(rail.firstElementChild?.className).not.toContain('border-b');
  expect(rail.style.width).toBe('392px');
  vi.stubGlobal('innerWidth', 1800);
  act(() => void window.dispatchEvent(new Event('resize')));
  expect(rail.style.width).toBe('416px');
  const click = (label: string) => act(() => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  act(() => tabs.querySelectorAll('button')[1]!.click());
  click('Expand inspector');
  expect(rail.style.width).toBe('560px');
  click('Restore inspector width');
  click('Collapse inspector');
  expect(document.contains(rail)).toBe(false);
  click('Show inspector');
  expect(document.querySelector<HTMLElement>('aside[aria-label="Lead panel"]')?.style.width).toBe('416px');
  expect(document.querySelector('[aria-label="Reading working tree"]')).not.toBeNull();
  expect(localStorage.getItem('relay.leadRail.width')).toBeNull();
});

test('the left separator clamps pointer drags and restores keyboard changes after remount', () => {
  localStorage.setItem('relay.leadRail.width', 'invalid');
  const rail = dock();
  const handle = rail.querySelector<HTMLElement>('[role="separator"][aria-orientation="vertical"]')!;
  handle.setPointerCapture = noop;
  const pointer = (type: string, clientX: number) => void handle.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1 }));
  expect(rail.style.width).toBe('336px');
  act(() => {
    pointer('pointerdown', 800);
    pointer('pointermove', 100);
  });
  expect(rail.style.width).toBe('560px');
  act(() => {
    pointer('pointermove', 1000);
    pointer('pointerup', 1000);
  });
  expect(localStorage.getItem('relay.leadRail.width')).toBe('280');
  act(() => void handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })));
  expect(handle.getAttribute('aria-valuenow')).toBe('288');
  unmountPages();
  expect(dock().style.width).toBe('288px');
});

test('blocked storage leaves keyboard resizing available', () => {
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
  const rail = dock();
  const handle = rail.querySelector('[role="separator"]')!;
  act(() => void handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' })));
  expect(rail.style.width).toBe('328px');
});

const clean = { source: 'worktree', worktree: { path: '/repo', branch: 'main' }, baseCommit: null, headCommit: null,
  files: [], slices: [], totalFiles: 0, truncatedFiles: false, totalAdditions: 0, totalDeletions: 0 };

test('focus during a Source read queues one fresh snapshot only while Source stays open', async () => {
  const wire = mountRail();
  const [agents, source] = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Inspector"] button'));
  const focus = () => act(() => void window.dispatchEvent(new Event('focus')));
  act(() => source!.click());
  focus();
  focus();
  expect(wire.calls('git.diff')).toHaveLength(1);
  await wire.answer('git.diff', clean);
  expect(wire.calls('git.diff')).toHaveLength(2);
  await wire.answer('git.diff', { ...clean, worktree: { ...clean.worktree, branch: 'updated' } });
  expect(document.querySelector('[aria-label="Branch / Worktree: updated"]')).not.toBeNull();
  expect(wire.calls('git.diff')).toHaveLength(2);
  focus();
  focus();
  act(() => agents!.click());
  await wire.answer('git.diff', clean);
  expect(wire.calls('git.diff')).toHaveLength(3);
});

test('the phone inspector loads Source only on activation and recovers through retry and refresh', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const mount = (open: boolean) => renderOnWire(<LeadActivity {...props} open={open} onOpenChange={noop} />);
  const closed = mount(false);
  expect(closed.views()).toEqual([]);
  expect(closed.calls('git.diff')).toEqual([]);
  const wire = mount(true);
  expect(document.querySelector('[role="dialog"]')?.getAttribute('data-side')).toBe('bottom');
  const [agents, source] = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="toggle-group-item"]'));
  expect(agents?.textContent).toBe('Agents');
  expect(agents?.dataset.state).toBe('on');
  expect(wire.calls('git.diff')).toEqual([]);
  act(() => source!.click());
  const request = { target: 'working', includeTree: true };
  expect(wire.calls('git.diff')).toEqual([request]);
  await wire.fail('git.diff', 'failed');
  act(() => document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  await wire.answer('git.diff', clean);
  expect(document.body.textContent).toContain('No local changes');
  act(() => void window.dispatchEvent(new Event('focus')));
  expect(wire.calls('git.diff')).toEqual([request, request, request]);
  await wire.answer('git.diff', { ...clean, worktree: { ...clean.worktree, branch: 'feature' } });
  expect(document.body.textContent).toContain('feature');
  act(() => agents!.click());
  act(() => void window.dispatchEvent(new Event('focus')));
  expect(wire.calls('git.diff')).toHaveLength(3);
});
