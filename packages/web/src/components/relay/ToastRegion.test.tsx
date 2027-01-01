// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import type { ToastItem } from '../../transport/ws';
import { TooltipProvider } from '../../ui/tooltip';
import { ToastRegion } from './ToastRegion';

afterEach(() => {
  unmountPages();
  vi.useRealTimers();
});

const toast = (id: string, overrides: Partial<ToastItem> = {}): ToastItem => ({
  id,
  tone: 'info',
  title: `Title ${id}`,
  body: `Body ${id}`,
  at: 1,
  ...overrides,
});

function render(toasts: readonly ToastItem[], onDismiss = vi.fn(), onNavigate = vi.fn()) {
  const root = pageRoot();
  act(() => {
    root.render(
      <TooltipProvider>
        <ToastRegion toasts={toasts} onDismiss={onDismiss} onNavigate={onNavigate} />
      </TooltipProvider>,
    );
  });
  return { onDismiss, onNavigate };
}

test('shows at most 4 newest toasts, navigates and dismisses on in-app hash click, and ignores non-hash URLs', () => {
  const { onDismiss, onNavigate } = render([
    toast('1'),
    toast('2', { url: 'https://evil.example' }),
    toast('3', { url: '/#/?settings=server.resources' }),
    toast('4'),
    toast('5'),
  ]);
  const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-toast-id]'));
  expect(cards.map((el) => el.dataset['toastId'])).toEqual(['2', '3', '4', '5']);
  expect(cards[0]?.querySelector('button[type="button"]')?.getAttribute('aria-label')).toBe('Dismiss notification');

  act(() => {
    cards[1]?.querySelector('button')?.click();
  });
  expect(onNavigate).toHaveBeenCalledWith('#/?settings=server.resources');
  expect(onDismiss).toHaveBeenCalledWith('3');

  act(() => {
    cards[3]?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss notification"]')?.click();
  });
  expect(onDismiss).toHaveBeenCalledWith('5');
});

test('auto-dismisses after timeout and pauses while hovered until pointer leaves', () => {
  vi.useFakeTimers();
  const { onDismiss } = render([toast('1', { tone: 'info' })]);
  const card = document.querySelector<HTMLElement>('[data-toast-id="1"]')!;

  act(() => {
    vi.advanceTimersByTime(3_000);
  });
  expect(onDismiss).not.toHaveBeenCalled();

  act(() => {
    card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  expect(onDismiss).not.toHaveBeenCalled();

  act(() => {
    card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
  });
  act(() => {
    vi.advanceTimersByTime(2_999);
  });
  expect(onDismiss).not.toHaveBeenCalled();

  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(onDismiss).toHaveBeenCalledWith('1');
});

test('error and warning toasts stay visible on mobile without an action and wrap text instead of clipping', () => {
  render([
    toast('info-plain', { tone: 'info' }),
    toast('warn-plain', { tone: 'warning', title: 'Warning heading', body: 'Warning details that should wrap on narrow screens' }),
    toast('err-plain', { tone: 'error', title: 'Error heading', body: 'Error details that should wrap on narrow screens' }),
    toast('info-action', { tone: 'info', action: { label: 'Undo', run: vi.fn() } }),
  ]);

  const byId = (id: string) => document.querySelector<HTMLElement>(`[data-toast-id="${id}"]`)!;
  expect(byId('info-plain').className).toContain('hidden md:flex');
  expect(byId('warn-plain').className).not.toContain('hidden');
  expect(byId('warn-plain').className).toContain('flex');
  expect(byId('err-plain').className).not.toContain('hidden');
  expect(byId('err-plain').className).toContain('flex');
  expect(byId('err-plain').getAttribute('role')).toBe('alert');
  expect(byId('err-plain').textContent).toContain('Error details that should wrap on narrow screens');
  expect(byId('info-action').className).not.toContain('hidden');
});
