// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { AppShell } from '../../layouts/AppShell';
import { navigate, useLocation, type AppLocation } from '../../layouts/nav';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { Modal } from '../../ui/modal';
import { DrillPage, MobileBody } from './Mobile';
import { FlatGroup, FlatList, FlatListRow, StatusRow } from './Panel';
import { HeaderDivider, NavDrawer, NavRail, PageHeader, TopBar } from './Shell';
import { TabViewport } from './Tabs';
import { DetailHeader, MasterDetail, Rail, RailItem, ResizableSidePane, Sheet } from './Templates';

const WORK_LOC: AppLocation = { kind: 'project', projectId: 'p1', screen: 'work', params: new URLSearchParams(), settings: null };

function setPhone(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)' ? false : matches,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
}

const byLabel = (label: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.getAttribute('aria-label') === label) ?? null;

beforeEach(() => {
  window.history.replaceState(null, '', '#/p/p1/work');
  setPhone(false);
});

afterEach(async () => {
  unmountPages();
  // A history step the test left in flight takes two of jsdom's tasks; let it land here, not in the next test as a Back nobody took.
  for (let task = 0; task < 2; task += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  // Not `location.hash =`, which would queue another popstate.
  window.history.replaceState(null, '', '#');
  delete (window as Partial<Window>).matchMedia;
});

test('FlatGroup, FlatList and FlatListRow render accessible roles, count, selection, highlight and data attributes', () => {
  const root = pageRoot();
  act(() => {
    root.render(
      <FlatGroup label="In flight" count={2} tone="building">
        <FlatList aria-label="Active slices">
          <FlatListRow selected data-slice="s1">
            <StatusRow tone="building" code="01" title="Build FlatList" />
          </FlatListRow>
          <FlatListRow highlighted data-slice="s2">
            <StatusRow tone="planned" code="02" title="Wire drill pane" />
          </FlatListRow>
        </FlatList>
      </FlatGroup>,
    );
  });

  const group = document.querySelector('section[aria-label="In flight"]') as HTMLElement;
  expect(group).not.toBeNull();
  const groupHeading = group.querySelector('h2') as HTMLElement;
  expect(groupHeading.textContent).toBe('In flight2');
  const headingTone = groupHeading.querySelector('[data-tone="building"]') as HTMLElement;
  expect(headingTone).not.toBeNull();
  expect(headingTone.querySelector('.lucide-circle-play')).not.toBeNull();
  expect(headingTone.querySelector('.lucide-loader-circle')).toBeNull();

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
        drill={drilled ? (
          <>
            <DetailHeader back={{ label: 'M143 · Native Look & Feel', onBack: () => setDrilled(false) }} breadcrumb="M143 › 02" title="Slice detail title" />
            <div role="tablist"><button type="button" role="tab" aria-selected="true">Overview</button></div>
            <p>Drilled slice body</p>
          </>
        ) : undefined}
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
          projects: [{ projectId: 'p1', engine: 'cold', summary: { title: 'Relay v3', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }],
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

test('MasterDetail sets data-dir push/pop on desktop inline drill and phone local push/pop', () => {
  function DesktopDemo() {
    const [drilled, setDrilled] = useState(false);
    return (
      <MasterDetail
        rail={<Rail label="Milestones"><RailItem selected onClick={() => undefined}>M143</RailItem></Rail>}
        detailHeader={<h2>Parent</h2>}
        drill={drilled ? <button type="button" onClick={() => setDrilled(false)}>Back to parent</button> : undefined}
      >
        <button type="button" onClick={() => setDrilled(true)}>Open drill</button>
      </MasterDetail>
    );
  }

  const root = pageRoot();
  act(() => root.render(<DesktopDemo />));
  const initialSection = document.querySelector('section') as HTMLElement;
  expect(initialSection.getAttribute('data-dir')).toBeNull();
  expect(initialSection.className).not.toContain('motion-drill');

  act(() => document.querySelector<HTMLButtonElement>('section button')?.click());
  const drilledSection = document.querySelector('section') as HTMLElement;
  expect(drilledSection.getAttribute('data-dir')).toBe('push');
  expect(drilledSection.className).toContain('motion-drill');

  act(() => document.querySelector<HTMLButtonElement>('section button')?.click());
  const parentSection = document.querySelector('section') as HTMLElement;
  expect(parentSection.getAttribute('data-dir')).toBe('pop');
  expect(parentSection.className).toContain('motion-drill');
  act(() => root.unmount());

  setPhone(true);
  function PhoneDemo() {
    return (
      <MasterDetail
        rail={<Rail label="Triggers"><RailItem onClick={() => undefined}>Nightly</RailItem></Rail>}
        detailHeader={<h2>Nightly detail</h2>}
      >
        <p>Output</p>
      </MasterDetail>
    );
  }
  const phoneRoot = pageRoot();
  act(() => phoneRoot.render(<PhoneDemo />));
  const railWrapper = () => document.querySelector('aside[aria-label="Triggers"]')?.parentElement as HTMLElement;
  expect(railWrapper().getAttribute('data-dir')).toBeNull();

  act(() => document.querySelector<HTMLElement>('[role="option"]')?.click());
  const pushedPane = document.querySelector('section') as HTMLElement;
  expect(pushedPane.getAttribute('data-dir')).toBe('push');
  expect(pushedPane.className).toContain('motion-drill');

  act(() => byLabel('Back to List')?.click());
  expect(railWrapper().getAttribute('data-dir')).toBe('pop');
  expect(railWrapper().className).toContain('motion-drill');
});

test('URL-driven DrillPage and MobileBody apply single directional motion-drill markers on push and pop', () => {
  setPhone(true);
  function Flow() {
    const location = useLocation();
    const drilled = location.params.has('milestone');
    if (drilled) {
      return (
        <DrillPage title="M143" backLabel="Roadmap" backTo="#/p/p1/work">
          <p>Milestone body</p>
        </DrillPage>
      );
    }
    return <MobileBody><p>Milestone list</p></MobileBody>;
  }

  const root = pageRoot();
  act(() => root.render(<Flow />));
  const initialBody = Array.from(document.querySelectorAll('p')).find((el) => el.textContent === 'Milestone list')?.parentElement as HTMLElement;
  expect(initialBody.getAttribute('data-dir')).toBeNull();

  act(() => navigate('#/p/p1/work?milestone=m143'));
  const pushedBody = Array.from(document.querySelectorAll('p')).find((el) => el.textContent === 'Milestone body')?.parentElement as HTMLElement;
  const pushedWrapper = pushedBody.parentElement as HTMLElement;
  expect(pushedWrapper.getAttribute('data-dir')).toBe('push');
  expect(pushedWrapper.className).toContain('motion-drill');
  expect(pushedBody.className).not.toContain('motion-drill');

  act(() => navigate('#/p/p1/work'));
  const poppedBody = Array.from(document.querySelectorAll('p')).find((el) => el.textContent === 'Milestone list')?.parentElement as HTMLElement;
  expect(poppedBody.getAttribute('data-dir')).toBe('pop');
  expect(poppedBody.className).toContain('motion-drill');
});

test('DrillPage and MasterDetailPane remount their motion-drill wrapper on milestone->slice and same-depth target switches, not on unrelated query params', () => {
  setPhone(true);
  function PhoneFlow() {
    const location = useLocation();
    const label = location.params.get('slice') ?? location.params.get('milestone') ?? 'root';
    return (
      <DrillPage title={label} backLabel="Roadmap" backTo="#/p/p1/work">
        <p>{label}</p>
      </DrillPage>
    );
  }
  const phoneWrapper = () => {
    const p = document.querySelector('p');
    return p?.parentElement?.parentElement as HTMLElement;
  };

  const root = pageRoot();
  act(() => root.render(<PhoneFlow />));
  act(() => navigate('#/p/p1/work?milestone=m1'));
  const m1 = phoneWrapper();
  expect(m1.getAttribute('data-dir')).toBe('push');
  expect(m1.className).toContain('motion-drill');

  act(() => navigate('#/p/p1/work?milestone=m1&slice=s1'));
  const s1 = phoneWrapper();
  expect(s1).not.toBe(m1);
  expect(s1.getAttribute('data-dir')).toBe('push');
  expect(s1.className).toContain('motion-drill');

  act(() => navigate('#/p/p1/work?milestone=m1&slice=s2'));
  const s2 = phoneWrapper();
  expect(s2).not.toBe(s1);
  expect(s2.getAttribute('data-dir')).toBe('push');
  expect(s2.className).toContain('motion-drill');

  act(() => navigate('#/p/p1/work?milestone=m1&slice=s2&filter=open'));
  const filtered = phoneWrapper();
  expect(filtered).toBe(s2);
  expect(filtered.getAttribute('data-dir')).toBeNull();
  act(() => root.unmount());

  setPhone(false);
  window.history.replaceState(null, '', '#/p/p1/work?milestone=m1');
  function DesktopFlow() {
    const location = useLocation();
    const slice = location.params.get('slice');
    return (
      <MasterDetail
        rail={<Rail label="Milestones"><RailItem selected onClick={() => undefined}>M1</RailItem></Rail>}
        detailHeader={<h2>M1</h2>}
        drill={slice ? <p>{slice}</p> : undefined}
      >
        <p>Milestone body</p>
      </MasterDetail>
    );
  }
  const desktopRoot = pageRoot();
  act(() => desktopRoot.render(<DesktopFlow />));
  const section = () => document.querySelector('section') as HTMLElement;

  act(() => navigate('#/p/p1/work?milestone=m1&slice=s1'));
  const d1 = section();
  expect(d1.getAttribute('data-dir')).toBe('push');
  expect(d1.className).toContain('motion-drill');

  act(() => navigate('#/p/p1/work?milestone=m1&slice=s2'));
  const d2 = section();
  expect(d2).not.toBe(d1);
  expect(d2.getAttribute('data-dir')).toBe('push');
  expect(d2.className).toContain('motion-drill');

  act(() => navigate('#/p/p1/work?milestone=m1&slice=s2&filter=open'));
  const dFiltered = section();
  expect(dFiltered).toBe(d2);
});

test('TabViewport omits data-dir initially and sets right/left direction from order index changes', () => {
  const order = ['overview', 'plan', 'checks', 'changes', 'timeline'] as const;
  function Demo() {
    const [tab, setTab] = useState<string>('overview');
    return (
      <>
        {order.map((name) => (
          <button key={name} type="button" onClick={() => setTab(name)}>{name}</button>
        ))}
        <TabViewport order={order} value={tab} className="body-slot">
          <span>{tab}</span>
        </TabViewport>
      </>
    );
  }

  const root = pageRoot();
  act(() => root.render(<Demo />));

  const viewport = () => document.querySelector<HTMLElement>('[data-slot="tab-viewport"]')!;
  const clickTab = (name: string) => {
    act(() => Array.from(document.querySelectorAll('button')).find((el) => el.textContent === name)?.click());
  };

  expect(viewport().getAttribute('data-dir')).toBeNull();
  expect(viewport().className).not.toContain('motion-tab');
  expect(viewport().className).toContain('body-slot');

  clickTab('checks');
  expect(viewport().getAttribute('data-dir')).toBe('right');
  expect(viewport().className).toContain('motion-tab');
  expect(viewport().textContent).toBe('checks');

  clickTab('plan');
  expect(viewport().getAttribute('data-dir')).toBe('left');
  expect(viewport().className).toContain('motion-tab');
  expect(viewport().textContent).toBe('plan');
});

function dispatchPointer(target: Element, type: string, clientY: number, pointerId = 1, clientX = 0) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { clientX, clientY, pointerId, button: 0, pointerType: 'touch' });
  target.dispatchEvent(event);
}

/** jsdom runs no Web Animations; stand in an in-flight open animation per node so a drag can be seen settling it. */
function stubOpenAnimation(node: HTMLElement) {
  const finish = vi.fn();
  Object.assign(node, { getAnimations: () => [{ finish }] });
  return finish;
}

test('mobile bottom Sheet tracks drag, dismisses past threshold, snaps back under threshold, and leaves Close button unaffected', () => {
  vi.useFakeTimers();
  try {
    setPhone(true);
    const onOpenChange = vi.fn();
    const root = pageRoot();
    act(() => {
      root.render(
        <Sheet open onOpenChange={onOpenChange} kind="picker" side="bottom" title="Filter">
          <p>Filter body</p>
        </Sheet>,
      );
    });

    const content = () => document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
    const overlay = () => document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]')!;
    const header = () => content().querySelector<HTMLElement>('header')!;
    const handle = () => content().querySelector<HTMLElement>('[data-slot="sheet-drag-handle"]')!;

    vi.spyOn(content(), 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, top: 0, left: 0, right: 390, bottom: 400, width: 390, height: 400, toJSON: () => ({}),
    });
    const sheetFinish = stubOpenAnimation(content());
    const scrimFinish = stubOpenAnimation(overlay());

    expect(handle()).not.toBeNull();
    expect(header().className).toContain('touch-none');

    // Interactive Close button ignores drag logic and still triggers Radix close
    const closeBtn = byLabel('Close', content())!;
    act(() => {
      dispatchPointer(closeBtn, 'pointerdown', 100);
      dispatchPointer(closeBtn, 'pointermove', 160);
    });
    expect(content().style.transform).toBe('');
    expect(overlay().style.opacity).toBe('');
    act(() => {
      dispatchPointer(closeBtn, 'pointerup', 160);
      closeBtn.click();
    });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    onOpenChange.mockClear();

    // Short slow drag tracks translate3d (clamped at 0 upward), settles the open animation once, dims scrim, snaps back, and clears styles
    act(() => {
      dispatchPointer(header(), 'pointerdown', 100);
      dispatchPointer(header(), 'pointermove', 80);
    });
    expect(content().style.transform).toBe('translate3d(0, 0px, 0)');
    expect(content().style.transition).toBe('none');
    expect(overlay().style.opacity).toBe('1');

    act(() => {
      vi.advanceTimersByTime(400);
      dispatchPointer(header(), 'pointermove', 148);
    });
    expect(sheetFinish).toHaveBeenCalledTimes(1);
    expect(scrimFinish).toHaveBeenCalledTimes(1);
    expect(content().style.transform).toBe('translate3d(0, 48px, 0)');
    expect(overlay().style.opacity).toBe('0.88');

    act(() => {
      dispatchPointer(header(), 'pointerup', 148);
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(content().style.transform).toBe('translate3d(0, 0, 0)');
    expect(content().style.transition).toBe('transform var(--overlay-open) var(--ease-drawer-open)');
    expect(overlay().style.opacity).toBe('1');
    expect(overlay().style.transition).toBe('opacity var(--overlay-open) var(--ease-drawer-open)');

    act(() => {
      vi.advanceTimersByTime(220);
    });
    expect(content().style.transition).toBe('transform var(--overlay-open) var(--ease-drawer-open)');
    act(() => {
      vi.advanceTimersByTime(60);
    });
    // Snap-back never touches inline `animation`, so the open keyframes cannot replay once it clears
    expect(content().style.transform).toBe('');
    expect(content().style.transition).toBe('');
    expect(content().style.animation).toBe('');
    expect(overlay().style.opacity).toBe('');
    expect(overlay().style.transition).toBe('');
    expect(overlay().style.animation).toBe('');

    // Drag past 50% (200px of 400px) slides continuously from release offset to full height before dismissing
    act(() => {
      dispatchPointer(handle(), 'pointerdown', 100);
      vi.advanceTimersByTime(500);
      dispatchPointer(handle(), 'pointermove', 300);
    });
    expect(overlay().style.opacity).toBe('0.5');
    act(() => {
      dispatchPointer(handle(), 'pointerup', 300);
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(content().style.transform).toBe('translate3d(0, 400px, 0)');
    expect(content().style.transition).toBe('transform 110ms var(--ease-drawer-close)');
    expect(overlay().style.opacity).toBe('0');
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(content().style.animation).toBe('none');
    expect(overlay().style.animation).toBe('none');
    onOpenChange.mockClear();

    // The controlled parent kept `open`, so the next frame restores animations and springs the sheet and scrim back
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(content().style.animation).toBe('');
    expect(content().style.transform).toBe('translate3d(0, 0, 0)');
    expect(content().style.transition).toBe('transform var(--overlay-open) var(--ease-drawer-open)');
    expect(overlay().style.opacity).toBe('1');

    // Fast short flick under 50% (30px in 20ms) snaps back on bottom sheets
    act(() => {
      dispatchPointer(handle(), 'pointerdown', 100);
      vi.advanceTimersByTime(20);
      dispatchPointer(handle(), 'pointermove', 130);
      dispatchPointer(handle(), 'pointerup', 130);
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(content().style.transform).toBe('translate3d(0, 0, 0)');

    // Unmount mid-snap-back clears inline styles on both sheet and overlay
    act(() => {
      dispatchPointer(header(), 'pointerdown', 100);
      vi.advanceTimersByTime(400);
      dispatchPointer(header(), 'pointermove', 140);
      dispatchPointer(header(), 'pointerup', 140);
    });
    const el = content();
    const scrim = overlay();
    act(() => root.unmount());
    expect(el.style.transform).toBe('');
    expect(el.style.transition).toBe('');
    expect(scrim.style.opacity).toBe('');
    expect(scrim.style.transition).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

test('mobile bottom Sheet pulls to dismiss from non-header content only at scrollTop <= 0 and ignores text fields, upward/horizontal scrolls, and taps', () => {
  vi.useFakeTimers();
  try {
    setPhone(true);
    const onOpenChange = vi.fn();
    const onPick = vi.fn();
    const root = pageRoot();
    act(() => {
      root.render(
        <Sheet open onOpenChange={onOpenChange} kind="form" side="bottom" title="Filter">
          <input type="text" aria-label="Search" />
          <textarea aria-label="Notes" />
          <select aria-label="Scope"><option>All</option></select>
          <div data-testid="nested-scroll">
            <button type="button" onClick={onPick}>Pick row</button>
          </div>
        </Sheet>,
      );
    });

    const content = () => document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
    const overlay = () => document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]')!;
    const bodyScroller = () => content().querySelector<HTMLElement>('.overflow-y-auto')!;
    const nestedScroller = () => content().querySelector<HTMLElement>('[data-testid="nested-scroll"]')!;
    const pickBtn = () => Array.from(content().querySelectorAll('button')).find((b) => b.textContent === 'Pick row')!;

    vi.spyOn(content(), 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, top: 0, left: 0, right: 390, bottom: 400, width: 390, height: 400, toJSON: () => ({}),
    });

    // Still tap on a body button never locks and keeps its click
    act(() => {
      dispatchPointer(pickBtn(), 'pointerdown', 200);
      dispatchPointer(pickBtn(), 'pointermove', 203);
      dispatchPointer(pickBtn(), 'pointerup', 203);
      pickBtn().click();
    });
    expect(content().style.transform).toBe('');
    expect(onPick).toHaveBeenCalledTimes(1);
    onPick.mockClear();

    // Upward and horizontal drags at scrollTop 0 abort without moving the sheet
    for (const [endY, endX] of [[180, 0], [202, 24]] as const) {
      act(() => {
        dispatchPointer(nestedScroller(), 'pointerdown', 200, 1, 0);
        dispatchPointer(nestedScroller(), 'pointermove', endY, 1, endX);
        dispatchPointer(nestedScroller(), 'pointermove', 280, 1, endX);
        dispatchPointer(nestedScroller(), 'pointerup', 280, 1, endX);
      });
      expect(content().style.transform).toBe('');
      expect(onOpenChange).not.toHaveBeenCalled();
    }

    // Text fields never trigger pull-to-dismiss
    for (const label of ['Search', 'Notes', 'Scope']) {
      const field = content().querySelector(`[aria-label="${label}"]`)!;
      act(() => {
        dispatchPointer(field, 'pointerdown', 200);
        dispatchPointer(field, 'pointermove', 320);
        dispatchPointer(field, 'pointerup', 320);
      });
      expect(content().style.transform).toBe('');
      expect(onOpenChange).not.toHaveBeenCalled();
    }

    // Scrolled body or nested scroller blocks pull-to-dismiss
    bodyScroller().scrollTop = 24;
    act(() => {
      dispatchPointer(nestedScroller(), 'pointerdown', 200);
      dispatchPointer(nestedScroller(), 'pointermove', 320);
      dispatchPointer(nestedScroller(), 'pointerup', 320);
    });
    expect(content().style.transform).toBe('');
    expect(onOpenChange).not.toHaveBeenCalled();

    bodyScroller().scrollTop = 0;
    nestedScroller().scrollTop = 12;
    act(() => {
      dispatchPointer(pickBtn(), 'pointerdown', 200);
      dispatchPointer(pickBtn(), 'pointermove', 320);
      dispatchPointer(pickBtn(), 'pointerup', 320);
    });
    expect(content().style.transform).toBe('');
    expect(onOpenChange).not.toHaveBeenCalled();

    // At scrollTop 0, downward pull past AXIS_LOCK_PX tracks 1:1, dims scrim, and dismisses past 50% threshold
    nestedScroller().scrollTop = 0;
    act(() => {
      dispatchPointer(pickBtn(), 'pointerdown', 200);
      dispatchPointer(pickBtn(), 'pointermove', 204);
    });
    expect(content().style.transform).toBe('');

    act(() => {
      vi.advanceTimersByTime(500);
      dispatchPointer(pickBtn(), 'pointermove', 400);
    });
    expect(content().style.transform).toBe('translate3d(0, 200px, 0)');
    expect(overlay().style.opacity).toBe('0.5');

    act(() => {
      dispatchPointer(pickBtn(), 'pointerup', 400);
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(content().style.transform).toBe('translate3d(0, 400px, 0)');
    expect(overlay().style.opacity).toBe('0');
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(onPick).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test('NavRail uses the shared header surface for the sidebar switcher', () => {
  const root = pageRoot();
  act(() => root.render(<NavRail header="Switch project" groups={[]} activeId="" />));
  expect(document.querySelector('[data-desktop-sidebar] > .header-surface')?.textContent).toBe('Switch project');
});

test('mobile left NavDrawer swipes left from nav rows without selecting them, keeps taps, yields to vertical scroll, snaps back short, and dismisses past threshold or flick', () => {
  vi.useFakeTimers();
  try {
    setPhone(true);
    const onOpenChange = vi.fn();
    const onSelect = vi.fn();
    const root = pageRoot();
    act(() => {
      root.render(
        <NavDrawer
          open
          onOpenChange={onOpenChange}
          header={<span>Relay</span>}
          activeId="work"
          onSelect={onSelect}
          groups={[[{ id: 'work', label: 'Work', icon: 'layers' }]]}
        />,
      );
    });

    const content = () => document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
    const overlay = () => document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]')!;
    const nav = () => content().querySelector<HTMLElement>('nav')!;

    vi.spyOn(content(), 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, top: 0, left: 0, right: 320, bottom: 844, width: 320, height: 844, toJSON: () => ({}),
    });

    // A still tap on a nav row (under the 6px axis lock) never starts a drag and keeps its click
    const navBtn = Array.from(nav().querySelectorAll('button')).find((b) => b.textContent?.includes('Work'))!;
    act(() => {
      dispatchPointer(navBtn, 'pointerdown', 120, 1, 200);
      dispatchPointer(navBtn, 'pointermove', 122, 1, 197);
      dispatchPointer(navBtn, 'pointerup', 122, 1, 197);
      navBtn.click();
    });
    expect(content().style.transform).toBe('');
    expect(onSelect).toHaveBeenCalledWith('work');
    expect(onOpenChange).not.toHaveBeenCalled();
    onSelect.mockClear();

    // Vertical-dominant gesture yields to scrolling without moving the drawer
    act(() => {
      dispatchPointer(nav(), 'pointerdown', 200, 1, 180);
      dispatchPointer(nav(), 'pointermove', 140, 1, 170);
      dispatchPointer(nav(), 'pointermove', 120, 1, 90);
      dispatchPointer(nav(), 'pointerup', 120, 1, 90);
    });
    expect(content().style.transform).toBe('');
    expect(content().style.transition).toBe('');
    expect(onOpenChange).not.toHaveBeenCalled();

    // Rightward drag clamps at 0, short slow left drag snaps back and clears after 280ms
    act(() => {
      dispatchPointer(nav(), 'pointerdown', 120, 1, 150);
      dispatchPointer(nav(), 'pointermove', 120, 1, 190);
    });
    expect(content().style.transform).toBe('translate3d(0px, 0, 0)');
    expect(content().style.transition).toBe('none');
    expect(overlay().style.opacity).toBe('1');

    act(() => {
      vi.advanceTimersByTime(400);
      dispatchPointer(nav(), 'pointermove', 120, 1, 102);
    });
    expect(content().style.transform).toBe('translate3d(-48px, 0, 0)');
    expect(overlay().style.opacity).toBe('0.85');

    act(() => {
      dispatchPointer(nav(), 'pointerup', 120, 1, 102);
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(content().style.transform).toBe('translate3d(0, 0, 0)');
    expect(content().style.transition).toBe('transform var(--overlay-open) var(--ease-drawer-open)');
    expect(overlay().style.opacity).toBe('1');
    expect(overlay().style.transition).toBe('opacity var(--overlay-open) var(--ease-drawer-open)');

    act(() => {
      vi.advanceTimersByTime(280);
    });
    expect(content().style.transform).toBe('');
    expect(content().style.transition).toBe('');
    expect(content().style.animation).toBe('');
    expect(overlay().style.opacity).toBe('');
    expect(overlay().style.transition).toBe('');
    expect(overlay().style.animation).toBe('');

    // Swiping left from a nav row, the drawer's main touch surface, dismisses without selecting it and glides off-screen
    act(() => {
      dispatchPointer(navBtn, 'pointerdown', 120, 1, 200);
      vi.advanceTimersByTime(500);
      dispatchPointer(navBtn, 'pointermove', 120, 1, 104);
    });
    expect(content().style.transform).toBe('translate3d(-96px, 0, 0)');
    expect(overlay().style.opacity).toBe('0.7');
    act(() => {
      dispatchPointer(navBtn, 'pointerup', 120, 1, 104);
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(content().style.transform).toBe('translate3d(-320px, 0, 0)');
    expect(overlay().style.opacity).toBe('0');
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    onOpenChange.mockClear();

    // Fast short left flick (>= 24px and >= 0.55 px/ms) dismisses and glides off-screen
    act(() => {
      dispatchPointer(nav(), 'pointerdown', 120, 1, 200);
      vi.advanceTimersByTime(20);
      dispatchPointer(nav(), 'pointermove', 120, 1, 170);
      dispatchPointer(nav(), 'pointerup', 120, 1, 170);
    });
    expect(content().style.transform).toBe('translate3d(-320px, 0, 0)');
    expect(overlay().style.opacity).toBe('0');
    act(() => {
      vi.advanceTimersByTime(240);
    });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    // Unmount mid-snap-back clears inline styles
    act(() => {
      dispatchPointer(nav(), 'pointerdown', 120, 1, 200);
      vi.advanceTimersByTime(400);
      dispatchPointer(nav(), 'pointermove', 120, 1, 160);
      dispatchPointer(nav(), 'pointerup', 120, 1, 160);
    });
    const el = content();
    const scrim = overlay();
    act(() => root.unmount());
    expect(el.style.transform).toBe('');
    expect(el.style.transition).toBe('');
    expect(scrim.style.opacity).toBe('');
    expect(scrim.style.transition).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

test('on a phone, Back dismisses the drawer, sheet or full-screen viewer on top, and leaves card modals alone', async () => {
  setPhone(true);
  window.history.replaceState(null, '', '#/p/p1/work');
  const closed: string[] = [];
  function Overlays() {
    const [open, setOpen] = useState<readonly string[]>(['drawer', 'sheet', 'viewer', 'card']);
    const close = (name: string) => (next: boolean) => {
      if (next) return;
      closed.push(name);
      setOpen((names) => names.filter((other) => other !== name));
    };
    return (
      <>
        <NavDrawer open={open.includes('drawer')} onOpenChange={close('drawer')} header={null} groups={[]} activeId="" onSelect={() => undefined} />
        <Sheet open={open.includes('sheet')} onOpenChange={close('sheet')} kind="form" title="Filter">body</Sheet>
        <Modal open={open.includes('viewer')} onOpenChange={close('viewer')} title="File" description="A file">body</Modal>
        <Modal size="dialog" open={open.includes('card')} onOpenChange={close('card')} title="Card" description="A card">body</Modal>
      </>
    );
  }
  const back = () => act(async () => {
    const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
    window.history.back();
    await popped;
  });
  const root = pageRoot();
  await act(async () => root.render(<Overlays />));
  await back();
  await back();
  await back();
  expect(closed).toEqual(['viewer', 'sheet', 'drawer']);
  expect(window.location.hash).toBe('#/p/p1/work');
});

test('the top bar keeps the parent link and decorative divider outside the page heading', () => {
  const root = pageRoot();
  act(() => root.render(
    <TopBar>
      <PageHeader breadcrumb={<a href="#worktrees">Worktrees</a>} title="Project notes" actions={<HeaderDivider />} />
    </TopBar>,
  ));
  const bar = document.querySelector('header')!;
  expect(bar.querySelector('a')?.textContent).toBe('Worktrees');
  expect(bar.querySelector('h1')?.textContent).toBe('Project notes');
  expect(bar.textContent).toBe('Worktrees/Project notes');
  expect(Array.from(bar.querySelectorAll('[aria-hidden="true"]'), node => node.textContent)).toEqual(['/', '']);
});

test('a resized side pane keeps its width through collapse and resets to the current default', () => {
  const root = pageRoot();
  const render = (width: number) => root.render(
    <ResizableSidePane storageKey="test.notes" minWidth={200} maxWidth={500} defaultWidth={width}
      ariaLabel="Notes" collapseLabel="Hide notes" expandLabel="Show notes" header="Notes">
      Draft
    </ResizableSidePane>,
  );
  const handle = () => document.querySelector('[role="separator"]')!;
  act(() => render(320));
  act(() => void handle().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' })));
  act(() => byLabel('Hide notes')!.click());
  expect(document.querySelector('aside')).toBeNull();
  act(() => render(360));
  act(() => byLabel('Show notes')!.click());
  expect(document.querySelector('aside')?.textContent).toContain('Draft');
  expect(handle().getAttribute('aria-valuenow')).toBe('312');
  act(() => void handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  expect(handle().getAttribute('aria-valuenow')).toBe('360');
});
