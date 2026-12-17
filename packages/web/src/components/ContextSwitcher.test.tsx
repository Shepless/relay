// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { ContextSwitcher } from './ContextSwitcher';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test('project selection opens Lead and dismisses the picker and drawer', () => {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const onNavigate = vi.fn();
  const projects = ['Alpha', 'Beta'].map(title => ({
    projectId: title, engine: 'cold' as const,
    summary: { title, active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 },
  }));
  act(() => root.render(<ContextSwitcher title="Alpha" projectId="Alpha" touch choices={{ projects, error: null }} onNavigate={onNavigate} />));
  act(() => document.querySelector('button')!.click());
  const menu = document.querySelector('[aria-label="Projects"]')!;
  expect(menu.querySelector('[aria-current]')?.textContent).toContain('Alpha');
  const beta = Array.from(menu.querySelectorAll('button')).find(button => button.textContent?.includes('Beta'))!;
  expect(beta.classList.contains('h-11')).toBe(true);
  act(() => beta.click());
  expect(location.hash).toBe('#/p/Beta/lead');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(onNavigate).toHaveBeenCalledOnce();
  act(() => root.unmount());
});
