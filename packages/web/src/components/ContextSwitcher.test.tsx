// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { ContextSwitcher } from './ContextSwitcher';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = (projectId: string, title: string, needs = 0) => ({
  projectId, path: `/work/${projectId}`, engine: 'cold', summary: { title, active: 0, queued: 0, needs, releaseReady: 0, updatedAt: 1 },
});
const PROJECTS = { projects: [project('p1', 'Relay', 2), project('p2', 'Billing')] };

afterEach(() => {
  unmountPages();
  window.location.hash = '';
});

const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-label="Switch context"]') as HTMLButtonElement;
const popover = () => document.querySelector<HTMLElement>('[data-slot="popover-content"]');
const rows = () => Array.from(popover()?.querySelectorAll('button') ?? []);
const row = (label: string) => rows().find((each) => each.textContent?.includes(label)) as HTMLButtonElement;

const mount = async (selected: string | null) => {
  const wire = renderOnWire(<ContextSwitcher selected={selected} />);
  await wire.show('projects', PROJECTS);
  return wire;
};
const openIt = () => act(() => trigger().click());
const type = (text: string) =>
  act(() => {
    const input = popover()?.querySelector('input') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

test('the trigger is one line: Home, or the project, with no path or "All projects" text', async () => {
  await mount(null);
  expect(trigger().textContent).toBe('Home');
  unmountPages();
  await mount('p1');
  expect(trigger().textContent).toBe('RRelay');
  expect(trigger().textContent).not.toMatch(/\/work|All projects/);
});

test('the popover lists Home and each project on one line, with Needs you only where something waits, and filters live', async () => {
  await mount('p1');
  openIt();
  expect(popover()?.textContent).toContain('Switch context');
  expect(rows().map((each) => each.textContent)).toEqual(['Home', 'RRelayNeeds you', 'BBilling', 'Add project']);
  expect(popover()?.textContent).not.toContain('/work');
  expect(row('Relay').querySelector('[aria-label="Current"]')).not.toBeNull();

  type('bill');
  expect(rows().map((each) => each.textContent)).toEqual(['Home', 'BBilling', 'Add project']);
  type('zzz');
  expect(popover()?.textContent).toContain('No projects match');
});

test('Home, a project and Add project navigate to their places, clearing the filter', async () => {
  await mount('p1');
  openIt();
  type('bill');
  act(() => row('Billing').click());
  expect(window.location.hash).toBe('#/p/p2/lead');
  expect(popover()).toBeNull();

  openIt();
  expect((popover()?.querySelector('input') as HTMLInputElement).value).toBe('');
  expect(rows()).toHaveLength(4);
  act(() => row('Home').click());
  expect(window.location.hash).toBe('#/home');

  openIt();
  act(() => row('Add project').click());
  expect(window.location.hash).toBe('#/home?add=1');
});
