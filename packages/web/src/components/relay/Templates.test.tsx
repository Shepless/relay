// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AppShell } from '../../layouts/AppShell';
import type { AppLocation } from '../../layouts/nav';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { DrillPage } from './Mobile';
import { FlatGroup, FlatList, FlatListRow, StatusRow } from './Panel';
import { DetailHeader, MasterDetail, Rail, RailItem } from './Templates';

const WORK_LOC: AppLocation = { kind: 'project', projectId: 'p1', screen: 'work', params: new URLSearchParams(), settings: null };

function setPhone(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

const byLabel = (label: string, scope: ParentNode = document) =>
  scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

beforeEach(() => {
  window.location.hash = '#/p/p1/work';
  setPhone(false);
});

afterEach(() => {
  unmountPages();
  window.location.hash = '';
  delete (window as Partial<Window>).matchMedia;
});

test('FlatGroup, FlatList and FlatListRow render accessible roles, count, selection, highlight and data attributes', () => {
  const root = pageRoot();
  act(() => {
    root.render(
      <FlatGroup label="In flight" count={2} tone="building">
        <FlatList aria-label="Active slices">
          <FlatListRow selected data-slice="s1">
            <StatusRow layout="dense" tone="building" code="01" title="Build FlatList" />
          </FlatListRow>
          <FlatListRow highlighted data-slice="s2">
            <StatusRow layout="dense" tone="planned" code="02" title="Wire drill pane" />
          </FlatListRow>
        </FlatList>
      </FlatGroup>,
    );
  });

  const group = document.querySelector('section[aria-label="In flight"]') as HTMLElement;
  expect(group).not.toBeNull();
  const groupHeading = group.querySelector('h2') as HTMLElement;
  expect(groupHeading.textContent).toBe('In flight2');
  expect(groupHeading.querySelector('[data-tone="building"]')).not.toBeNull();

  const list = group.querySelector('[role="list"][data-slot="flat-list"][aria-label="Active slices"]') as HTMLElement;
  expect(list).not.toBeNull();
  const items = Array.from(list.querySelectorAll<HTMLElement>('[role="listitem"]'));
  expect(items.map((el) => [el.getAttribute('data-slice'), el.getAttribute('aria-current'), el.getAttribute('data-highlighted')])).toEqual([
    ['s1', 'true', null],
    ['s2', null, 'true'],
  ]);
});

test('DetailHeader renders optional back button, breadcrumb, h2 title, actions and badges', () => {
  const onBack = vi.fn();
  const root = pageRoot();
  act(() => {
    root.render(
      <DetailHeader
        back={{ label: 'M143 · Native Look & Feel', onBack }}
        breadcrumb="M143 › 02"
        title="URL-backed slice drill page on phones"
        actions={<button type="button">Stop</button>}
        badges={<span>Building · Review</span>}
      />,
    );
  });

  const backButton = byLabel('Back to M143 · Native Look & Feel');
  expect(backButton?.textContent).toContain('M143 · Native Look & Feel');
  act(() => backButton?.click());
  expect(onBack).toHaveBeenCalledTimes(1);

  expect(document.querySelector('header')?.textContent).toContain('M143 › 02');
  expect(document.querySelector('h2')?.textContent).toBe('URL-backed slice drill page on phones');
  expect(document.querySelector('header')?.textContent).toContain('Stop');
  expect(document.querySelector('header')?.textContent).toContain('Building · Review');
});

test('MasterDetail desktop drill swaps the detail pane, keeps the Rail mounted, and restores parent on back', () => {
  function Demo() {
    const [drilled, setDrilled] = useState(false);
    const rail = (
      <Rail label="Milestones">
        <RailItem selected onClick={() => undefined}>M143 · Native Look & Feel</RailItem>
      </Rail>
    );
    return (
      <MasterDetail
        rail={rail}
        detailHeader={<h2>Milestone overview</h2>}
        listBar={<span>5 shown</span>}
        drill={drilled ? {
          backLabel: 'M143 · Native Look & Feel',
          onBack: () => setDrilled(false),
          header: <DetailHeader breadcrumb="M143 › 02" title="Slice detail title" />,
          below: <div role="tablist"><button type="button" role="tab" aria-selected="true">Overview</button></div>,
          children: <p>Drilled slice body</p>,
        } : undefined}
      >
        <button type="button" onClick={() => setDrilled(true)}>Open slice 02</button>
      </MasterDetail>
    );
  }

  const root = pageRoot();
  act(() => root.render(<Demo />));

  expect(document.querySelector('aside[aria-label="Milestones"]')).not.toBeNull();
  expect(document.querySelector('h2')?.textContent).toBe('Milestone overview');
  expect(document.querySelector('section')?.textContent).toContain('5 shown');

  act(() => document.querySelector<HTMLButtonElement>('section button')?.click());
  expect(document.querySelector('aside[aria-label="Milestones"]')).not.toBeNull();
  expect(document.querySelector('h2')?.textContent).toBe('Slice detail title');
  expect(document.querySelector('section')?.textContent).not.toContain('Milestone overview');
  expect(document.querySelector('section')?.textContent).not.toContain('5 shown');
  expect(document.querySelector('[role="tablist"]')?.textContent).toContain('Overview');
  expect(document.querySelector('section')?.textContent).toContain('Drilled slice body');

  act(() => byLabel('Back to M143 · Native Look & Feel')?.click());
  expect(document.querySelector('h2')?.textContent).toBe('Milestone overview');
  expect(document.querySelector('section')?.textContent).toContain('Open slice 02');
});

test('DrillPage renders short title in TopBar and full DetailHeader plus below row once above the scrolling body', () => {
  setPhone(true);
  const root = pageRoot();
  act(() => {
    root.render(
      <AppShell
        location={WORK_LOC}
        projectTitle="Relay v3"
        projectChoices={{
          projects: [{ projectId: 'p1', engine: 'cold', summary: { title: 'Relay v3', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } }],
          error: null,
        }}
        onOpenQuickSwitcher={() => undefined}
        version="3.40.0"
        updateTo={null}
      >
        <DrillPage
          title="M143 › 02"
          backLabel="M143"
          backTo="#/p/p1/work?milestone=m143"
          header={<DetailHeader title="URL-backed slice drill page on phones" badges={<span>Building</span>} />}
          below={<div role="tablist"><button type="button" role="tab" aria-selected="true">Overview</button></div>}
          flush
        >
          <p>Scrollable slice content</p>
        </DrillPage>
      </AppShell>,
    );
  });

  const topBar = document.querySelector('header') as HTMLElement;
  expect(topBar.textContent).toContain('M143 › 02');
  expect(topBar.textContent).not.toContain('URL-backed slice drill page on phones');
  expect(byLabel('Back to M143', topBar)).not.toBeNull();

  const detailHeaders = document.querySelectorAll('h2');
  expect(detailHeaders).toHaveLength(1);
  expect(detailHeaders[0]?.textContent).toBe('URL-backed slice drill page on phones');

  const tablist = document.querySelector('[role="tablist"]');
  const body = Array.from(document.querySelectorAll('p')).find((el) => el.textContent === 'Scrollable slice content');
  expect(tablist).not.toBeNull();
  expect(body).not.toBeNull();
  expect(Boolean(detailHeaders[0]!.compareDocumentPosition(tablist!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(Boolean(tablist!.compareDocumentPosition(body!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});
