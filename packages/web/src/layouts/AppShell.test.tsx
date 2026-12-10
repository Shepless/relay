// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { Button } from '../ui/button';
import { AppShell } from './AppShell';
import type { RouteId } from './nav';
import { SlideOverProvider, useSlideOver } from './slide-over';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function OpensSlideOver() {
  const slideOver = useSlideOver();
  return <Button onClick={() => slideOver.open({ title: 'Slice detail', description: 'One slice', body: 'Its plan' })}>Details</Button>;
}

/** The shell on the Work page, with a page that opens the slide-over. */
function renderShell(unreadRoutes: ReadonlySet<RouteId> = new Set()) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  act(() =>
    root.render(
      <SlideOverProvider>
        <AppShell route="work" projectSelector={<div>Project selector</div>} unreadRoutes={unreadRoutes}>
          <OpensSlideOver />
        </AppShell>
      </SlideOverProvider>,
    ),
  );
  return root;
}

/** The one element matching `selector` inside `within`; the test fails if there is none. */
function find(selector: string, within: ParentNode = document): HTMLElement {
  const element = within.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`nothing matches ${selector}`);
  return element;
}

function byText(text: string): HTMLElement {
  const match = Array.from(document.querySelectorAll<HTMLElement>('button, a')).find((element) => element.textContent?.trim() === text);
  if (match === undefined) throw new Error(`nothing reads ${text}`);
  return match;
}

const links = (within: ParentNode): HTMLAnchorElement[] => Array.from(within.querySelectorAll('a'));
const labels = (nav: HTMLElement) => links(nav).map((link) => link.textContent);
const click = (element: HTMLElement) => act(() => element.click());

afterEach(() => {
  document.body.innerHTML = '';
});

test('the shell has one left sidebar with the project and system nav, a drawer behind the menu button, and a contextual slide-over instead of a right panel', () => {
  const root = renderShell();
  const sidebar = find('aside[aria-label="Sidebar"]');
  expect(document.querySelectorAll('aside')).toHaveLength(1);
  expect(sidebar.textContent).toContain('Project selector');
  expect(labels(find('nav[aria-label="Project"]', sidebar))).toEqual(['Lead', 'Work', 'Releases', 'Preview', 'Knowledge', 'Triggers', 'Efficiency', 'Project settings']);
  expect(labels(find('nav[aria-label="System"]', sidebar))).toEqual(['Agents', 'Workflows', 'Subscriptions', 'Integrations', 'System settings']);
  expect(find('[aria-current="page"]', sidebar).textContent).toBe('Work');
  // Project and System links share one size: same row height, text size and icon size.
  const sizing = (link: HTMLAnchorElement) => [link.className.match(/\b(h-\d+|text-(xs|sm|base))\b/g), link.querySelector('svg')?.getAttribute('class')?.match(/\bsize-[\d.]+\b/g)];
  for (const name of ['Project', 'System']) {
    for (const link of links(find(`nav[aria-label="${name}"]`, sidebar))) expect(sizing(link)).toEqual([['h-8', 'text-sm'], ['size-4']]);
  }

  click(find('button[aria-label="Open navigation"]'));
  const lead = links(find('nav[aria-label="Project"]', find('[role="dialog"]'))).find((link) => link.textContent === 'Lead');
  expect(lead?.getAttribute('href')).toBe('#/lead');
  click(lead ?? find('[role="dialog"]'));
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  click(byText('Details'));
  expect(find('[role="dialog"]').textContent).toContain('Slice detail');
  expect(find('[role="dialog"]').textContent).toContain('Its plan');
  click(byText('Close'));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => root.unmount());
});

test('the Relay brand mark sits beside the name in both the sidebar and the phone top bar', () => {
  renderShell();
  const homeLinks = links(document).filter((link) => link.textContent === 'Relay');
  expect(homeLinks.map((link) => link.querySelector('svg[aria-hidden="true"]') !== null)).toEqual([true, true]);
});

test('an unread page is dotted in its nav link and, on a phone, on the menu button, and nothing is dotted when none is unread', () => {
  const dots = (within: ParentNode) => Array.from(within.querySelectorAll('[aria-label="Unread"]'));
  let root = renderShell();
  expect(dots(document)).toHaveLength(0);
  act(() => root.unmount());
  document.body.innerHTML = '';

  root = renderShell(new Set<RouteId>(['triggers']));
  const nav = find('nav[aria-label="Project"]', find('aside[aria-label="Sidebar"]'));
  expect(links(nav).filter((link) => dots(link).length > 0).map((link) => link.textContent)).toEqual(['Triggers']);
  expect(dots(find('button[aria-label="Open navigation"]'))).toHaveLength(1);
  act(() => root.unmount());
});
