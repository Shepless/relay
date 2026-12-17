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

function dock() {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === XL_UP, addEventListener: noop, removeEventListener: noop }));
  renderOnWire(<LeadRail {...props} />);
  return document.querySelector<HTMLElement>('aside[aria-label="Lead panel"]')!;
}

test('the pill inspector follows the viewport and restores its tab and width after expanding and collapsing', () => {
  vi.stubGlobal('innerWidth', 1400);
  const rail = dock();
  const tabs = rail.querySelector('[aria-label="Inspector"]')!;
  expect(rail.parentElement?.classList.contains('bg-card')).toBe(true);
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
  expect(document.body.textContent).toContain('Source unavailable');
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

test('the phone inspector subscribes only when opened and defaults to Agents and shows the missing Source capability', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const mount = (open: boolean) => renderOnWire(<LeadActivity {...props} open={open} onOpenChange={noop} />);
  expect(mount(false).views()).toEqual([]);
  const wire = mount(true);
  expect(document.querySelector('[role="dialog"]')?.getAttribute('data-side')).toBe('bottom');
  const [agents, source] = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="toggle-group-item"]'));
  expect(agents?.textContent).toBe('Agents');
  expect(agents?.dataset.state).toBe('on');
  act(() => source!.click());
  expect(document.body.textContent).toContain('Source unavailable');
  expect(wire.views()).toEqual(['workRail', 'releases']);
});
