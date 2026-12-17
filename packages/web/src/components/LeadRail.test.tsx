// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { LeadActivity } from './LeadRail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  unmountPages();
  vi.unstubAllGlobals();
});

test('the phone inspector subscribes only when opened and defaults to Agents and shows the missing Source capability', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const noop = () => undefined;
  const mount = (open: boolean) => renderOnWire(<LeadActivity open={open} onOpenChange={noop} projectId="p" needs={[]} runningAgents={[]} leadChats={[]}
    onOpenSlice={noop} onOpenAgent={noop} onOpenChat={noop} onOpenPlaybook={noop} />);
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
