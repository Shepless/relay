// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { ContextSwitcher, ProjectSwitcherSheet } from './ContextSwitcher';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const project = (projectId: string, title: string, needs = 0) => ({
  projectId, path: `/work/${projectId}`, engine: 'cold', summary: { title, active: 0, queued: 0, needs, releaseReady: 0, updatedAt: 1 },
});
const PROJECTS = { projects: [project('p1', 'Relay', 2), project('p2', 'Billing')] };

afterEach(() => {
  unmountPages();
  window.location.hash = '';
});

const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-label="Switch project"]') as HTMLButtonElement;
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

test('one switcher trigger: the Relay mark and "All projects" on Home, the monogram and project name inside one, and no standalone Relay home link', async () => {
  await mount(null);
  expect(document.querySelector('a[aria-label="Relay home"]')).toBeNull();
  expect(trigger().textContent).toBe('All projects');
  expect(trigger().querySelector('svg[viewBox="0 0 100 100"]')).not.toBeNull();
  unmountPages();
  await mount('p1');
  expect(trigger().textContent).toBe('RRelay');
  expect(trigger().textContent).not.toMatch(/\/work|All projects/);
});

test('the popover says why the list is empty: loading, a failed read, or no projects yet', async () => {
  const wire = renderOnWire(<ContextSwitcher selected={null} />);
  openIt();
  expect(popover()?.textContent).toContain('Loading projects…');
  await wire.failView('projects', 'The connection dropped');
  expect(popover()?.textContent).toContain('The connection dropped');
  unmountPages();
  await renderOnWire(<ContextSwitcher selected={null} />).show('projects', { projects: [] });
  openIt();
  expect(popover()?.textContent).toContain('No projects yet');
});

test('the popover lists Home and each project on one line, with Needs you only where something waits, and filters live', async () => {
  await mount('p1');
  openIt();
  expect(popover()?.textContent).toContain('Switch context');
  expect(rows().map((each) => each.textContent)).toEqual(['Home', 'RRelayNeeds you', 'BBilling', 'Add project']);
  expect(popover()?.textContent).not.toContain('/work');
  // The Projects heading sits under a full-width rule, not in a row with a stretched one.
  const heading = Array.from(popover()?.querySelectorAll('.relay-overline') ?? []).find((each) => each.textContent === 'Projects');
  expect(heading?.previousElementSibling?.getAttribute('role')).toBe('none');
  expect(heading?.nextElementSibling?.tagName).toBe('INPUT');
  expect(rows().filter((each) => each.getAttribute('aria-current') !== null).map((each) => each.textContent)).toEqual(['RRelayNeeds you']);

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

const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
const sheetRows = () => Array.from(sheet()?.querySelectorAll('button') ?? []).filter((each) => each.getAttribute('aria-label') !== 'Close');


function SheetHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="open" onClick={() => setOpen(true)}>open</button>
      <ProjectSwitcherSheet selected="p1" open={open} onOpenChange={setOpen} />
    </>
  );
}

test('on a phone the controlled Project Switcher sheet lists Home, search, projects, Add project', async () => {
  const wire = renderOnWire(<SheetHarness />);
  await wire.show('projects', PROJECTS);
  const opener = () => document.querySelector<HTMLButtonElement>('[data-testid="open"]') as HTMLButtonElement;
  expect(sheet()).toBeNull();
  act(() => opener().click());
  expect(sheet()?.getAttribute('data-side')).toBe('bottom');
  expect(sheet()?.textContent).toContain('Switch project');
  expect(sheetRows().map((each) => each.textContent)).toEqual(['Home', 'RRelayNeeds you', 'BBilling', 'Add project']);
  expect(sheetRows().filter((each) => each.getAttribute('aria-current') !== null).map((each) => each.textContent)).toEqual(['RRelayNeeds you']);

  const input = sheet()?.querySelector('input') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'bill');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(sheetRows().map((each) => each.textContent)).toEqual(['Home', 'BBilling', 'Add project']);
  act(() => sheetRows()[1]?.click());
  expect(window.location.hash).toBe('#/p/p2/lead');
  expect(sheet()).toBeNull();

  act(() => opener().click());
  expect((sheet()?.querySelector('input') as HTMLInputElement).value).toBe('');
  act(() => sheetRows().find((each) => each.textContent === 'Add project')?.click());
  expect(window.location.hash).toBe('#/home?add=1');
});
