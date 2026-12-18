// @vitest-environment jsdom
import { viewSub, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { XL_UP } from '../ui/use-media-query';
import { TooltipProvider } from '../ui/tooltip';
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

function desktop() {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === XL_UP, addEventListener: noop, removeEventListener: noop }));
}

function mountRail() {
  desktop();
  return renderOnWire(<LeadRail {...props} />);
}

function dock() {
  mountRail();
  return document.querySelector<HTMLElement>('aside[aria-label="Lead panel"]')!;
}

test('the pill inspector follows the viewport and restores its tab and width after hiding and reopening', () => {
  vi.stubGlobal('innerWidth', 1400);
  const rail = dock();
  const tabs = rail.querySelector('[aria-label="Inspector"]')!;
  expect(rail.parentElement?.classList.contains('bg-background')).toBe(true);
  expect(Array.from(tabs.querySelectorAll('button'), item => item.textContent)).toEqual(['Agents', 'Source', 'Terminal']);
  expect(tabs.className).toContain('rounded-full');
  expect(Array.from(tabs.classList)).toEqual(expect.arrayContaining(['bg-track', 'h-7', 'w-full']));
  expect(tabs.querySelector('[data-state="on"]')?.className).toContain('data-[state=on]:bg-selected');
  expect(rail.firstElementChild?.className).not.toContain('border-b');
  expect(rail.style.width).toBe('392px');
  vi.stubGlobal('innerWidth', 1800);
  act(() => void window.dispatchEvent(new Event('resize')));
  expect(rail.style.width).toBe('416px');
  const click = (label: string) => act(() => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  act(() => tabs.querySelectorAll('button')[1]!.click());
  expect(rail.querySelector('[aria-label="Expand inspector"], [aria-label="Restore inspector width"]')).toBeNull();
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
  const capsule = handle.querySelector('.bg-card')!;
  expect(Array.from(capsule.classList)).toEqual(expect.arrayContaining(['rounded-full', 'border', 'border-edge', 'w-[7px]', 'h-7']));
  expect(Array.from(capsule.firstElementChild!.classList)).toEqual(expect.arrayContaining([
    'w-[1.5px]', 'h-3', 'group-hover:bg-foreground', 'group-active:bg-foreground', 'group-focus-visible:bg-foreground',
  ]));
  handle.setPointerCapture = noop;
  const pointer = (type: string, clientX: number) => void handle.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1 }));
  expect(rail.style.width).toBe('340px');
  act(() => {
    pointer('pointerdown', 800);
    pointer('pointermove', 100);
  });
  expect(rail.style.width).toBe('720px');
  act(() => {
    pointer('pointermove', 1000);
    pointer('pointerup', 1000);
  });
  expect(localStorage.getItem('relay.leadRail.width')).toBe('340');
  act(() => void handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })));
  expect(handle.getAttribute('aria-valuenow')).toBe('348');
  unmountPages();
  const restored = dock();
  expect(restored.style.width).toBe('348px');
  act(() => void restored.querySelector('[role="separator"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  expect(localStorage.getItem('relay.leadRail.width')).toBeNull();
  expect(restored.style.width).toBe('340px');
});

test('blocked storage leaves keyboard resizing available', () => {
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
  const rail = dock();
  const handle = rail.querySelector('[role="separator"]')!;
  act(() => void handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })));
  expect(rail.style.width).toBe('348px');
});

test('the width bounds are 340-720 and clamp a narrower stored width and keyboard shrinking', () => {
  localStorage.setItem('relay.leadRail.width', '280');
  const rail = dock();
  const handle = rail.querySelector('[role="separator"]')!;
  expect(handle.getAttribute('aria-valuemin')).toBe('340');
  expect(handle.getAttribute('aria-valuemax')).toBe('720');
  expect(rail.style.width).toBe('340px');
  act(() => void handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' })));
  expect(rail.style.width).toBe('340px');
});

const clean = { source: 'worktree', worktree: { path: '/repo', branch: 'main' }, baseCommit: null, headCommit: null,
  files: [], slices: [], totalFiles: 0, truncatedFiles: false, totalAdditions: 0, totalDeletions: 0 };
const build = (sliceId: SliceId) => ({ sliceId, title: 'Build', code: 'M127/01', branch: 'relay/build' });

test('Source renders pushed revisions without focus reads and resubscribes after leaving', async () => {
  const wire = mountRail();
  const [agents, source] = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Inspector"] button'));
  expect(wire.views()).not.toContain('source');
  act(() => source!.click());
  await wire.show('source', clean);
  expect(document.body.textContent).toContain('No files');
  await wire.show('source', { ...clean, worktree: { ...clean.worktree, branch: 'updated' } });
  expect(document.querySelector('[aria-label="Branch / Worktree: updated"]')).not.toBeNull();
  act(() => void window.dispatchEvent(new Event('focus')));
  expect(wire.calls('git.diff')).toEqual([]);
  act(() => agents!.click());
  act(() => source!.click());
  expect(document.querySelector('[aria-label="Branch / Worktree: updated"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Reading working tree"]')).toBeNull();
  expect(wire.views().filter(name => name === 'source')).toHaveLength(2);
});

const base = {
  sliceId: '1b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f' as SliceId,
  title: 'Build', state: 'active' as const, hold: null, nextRetryAt: null,
  currentStep: 'build', workflowSlug: 'feature',
};
const slice = { ...base, milestoneId: '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b',
  milestoneCode: 'M127', milestoneTitle: 'Source', queuedSeq: null, updatedAt: 0 };

test('single-step playbooks show only the active header and workflow metadata', async () => {
  const wire = mountRail();
  const run = {
    runId: '11111111-2222-4333-8444-555555555555', workflowSlug: 'ui_design', title: 'UI Design', objective: '  ',
    state: 'running', error: null, createdAt: 0, updatedAt: 0,
    steps: [{ name: 'design', type: 'agent', output: 'design', status: 'running', sessionId: null,
      artifacts: [], startedAt: 0, endedAt: null, model: 'gpt-6', runner: 'codex' }],
  };
  await wire.show('workRail', { active: [], queued: [], recent: [], playbooks: [run] });
  const card = document.querySelector('[data-kind="playbook"]')!;
  expect(card.querySelector('p')?.textContent).toBe('UI Design');
  expect(card.querySelector('[data-tone="active"].border-t-foreground')?.classList.contains('motion-safe:animate-spin')).toBe(true);
  expect(card.children[1]?.textContent).toBe('UI Designgpt-6');
  expect(card.childElementCount).toBe(2);
  expect(card.querySelector('[role="progressbar"], [data-slot="tooltip-trigger"]')).toBeNull();
});

test('Agents shows live work on Source, prioritizes owner holds and clears when only queued work remains', async () => {
  const wire = mountRail();
  const [agents, source] = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Inspector"] button'));
  const work = { active: [{ ...slice, sliceCode: 'M127-1' }], queued: [], recent: [{ ...slice, state: 'completed' }], playbooks: [] };
  await wire.show('workRail', work);
  expect(document.querySelector('[data-kind=slice] p')?.textContent).toBe('M127-1 Build');
  expect(document.querySelector('[aria-label=Recent]')).toBeNull();
  expect(agents!.querySelector('.sr-only')?.textContent).toBe('1 active');
  expect(document.querySelector('[data-kind=slice] ol [data-tone=active]')).not.toBeNull();
  act(() => source!.click());
  const dot = agents!.querySelector('[data-tone="building"]');
  expect(Array.from(dot!.classList)).toEqual(expect.arrayContaining(['text-info', 'animate-pulse', 'motion-reduce:animate-none']));
  expect(agents!.classList.contains('items-center')).toBe(true);

  const held = { ...slice, sliceId: '19ca7531-7d2f-4e8a-9c6b-1a2b3c4d5e60', hold: { code: 'waiting_owner', reason: 'Approve', since: 0 } };
  await wire.show('workRail', { ...work, active: [slice, held] });
  expect(agents!.querySelector('.sr-only')?.textContent).toBe('1 needs you');
  expect(agents!.querySelector('.text-warning')).not.toBeNull();
  expect(agents!.querySelector('.animate-pulse')).toBeNull();

  act(() => agents!.click());
  expect(document.querySelector('[aria-label="Build · Needs you"]')?.firstElementChild?.className).toContain('border-warning');
  act(() => source!.click());
  await wire.show('workRail', { ...work, active: [], queued: [{ ...slice, state: 'queued', currentStep: null, queuedSeq: 1 }] });
  expect(agents!.querySelector('[data-tone], .sr-only')).toBeNull();
  expect(wire.views().filter(name => name === 'workRail')).toHaveLength(1);
  act(() => agents!.click());
  expect(document.querySelector('[aria-label="Queued"] [data-presence="still"]')).not.toBeNull();
});

test.each([false, true])('Agents expands and collapses the Active heading above Queued unless motion is reduced (%s)', async (reduce) => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === XL_UP || (reduce && query === '(prefers-reduced-motion: reduce)'), addEventListener: noop, removeEventListener: noop,
  }));
  const wire = renderOnWire(<LeadRail {...props} />);
  const queuedOnly = { active: [], queued: [{ ...slice, state: 'queued', currentStep: null, queuedSeq: 1 }], recent: [], playbooks: [] };
  const busy = { ...queuedOnly, active: [slice] };
  const active = () => document.querySelector<HTMLElement>('section[aria-label="Active"]');
  const card = () => active()!.querySelector<HTMLElement>('[data-presence]')!;
  await wire.show('workRail', queuedOnly);
  const queued = document.querySelector('section[aria-label="Queued"] [data-presence="still"]')!;
  expect(queued).not.toBeNull();
  expect(active()).toBeNull();
  vi.useFakeTimers();
  try {
    await wire.show('workRail', busy);
    const section = active()!;
    const headingRow = section.firstElementChild!;
    expect(section.dataset.groupPresence).toBe(reduce ? 'still' : 'enter');
    expect(card().dataset.presence).toBe(reduce ? 'still' : 'enter');
    expect(headingRow.querySelector('h3')!.textContent).toBe('Active · 1');
    expect(headingRow.classList.contains('starting:grid-rows-[0fr]')).toBe(!reduce);

    await wire.show('workRail', queuedOnly);
    if (!reduce) {
      expect(active()).toBe(section);
      expect(section.dataset.groupPresence).toBe('exit');
      expect(headingRow.classList.contains('grid-rows-[0fr]')).toBe(true);
      expect(card().hasAttribute('inert')).toBe(true);
      act(() => void vi.advanceTimersByTime(159));
      expect(active()).toBe(section);
      expect(queued.isConnected).toBe(true);
      act(() => void vi.advanceTimersByTime(1));
    }
    expect(active()).toBeNull();
    expect(queued.isConnected).toBe(true);
    if (!reduce) {
      await wire.show('workRail', busy);
      await wire.show('workRail', queuedOnly);
      await wire.show('workRail', busy);
      act(() => void vi.advanceTimersByTime(160));
      expect(active()!.hasAttribute('inert')).toBe(false);
      expect(card().hasAttribute('inert')).toBe(false);
    }
  } finally {
    vi.useRealTimers();
  }
});

test('selecting a slice keeps the checkout branch while its own diff loads', async () => {
  const wire = mountRail();
  await wire.show('workRail', { active: [{ ...slice, sliceCode: 'M127-2' }], queued: [], recent: [], playbooks: [] });
  act(() => document.querySelectorAll<HTMLButtonElement>('[aria-label="Inspector"] button')[1]!.click());
  await wire.show('source', { ...clean, worktrees: [build(slice.sliceId)] });
  const openMenu = () => act(() => void document.querySelector('[aria-label^="Branch / Worktree:"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  openMenu();
  act(() => document.querySelector<HTMLElement>('[role="menuitem"]:last-child')!.click());
  expect(document.querySelector('[aria-label="Branch / Worktree: M127-2"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Reading working tree"]')).not.toBeNull();
  openMenu();
  expect(document.querySelector('[role="menuitem"]')?.textContent).toBe('main');
});

test('only a slice with a live build is selectable; retry stays on it and its removal returns to the checkout', ({ onTestFinished }) => {
  desktop();
  const held = { ...slice, sliceId: '2c6d4b2f-8e3a-4f9b-8d7c-2b3c4d5e6f70' as SliceId, state: 'queued' as const, queuedSeq: 1 };
  let updateCode: ((code: string) => void) | undefined;
  const patches = new Map<string, (value: unknown, rev: number) => void>();
  const subscribed: (string | undefined)[] = [];
  let builds = [build(slice.sliceId)];
  const live = () => ({ ...clean, worktree: { path: '/build', branch: 'relay/build' }, worktrees: builds });
  const failed = () => ({ ...clean, source: 'none', worktree: null, worktrees: builds });
  const replies = [failed];
  // Each target change and retry gets a new subscription id.
  const socket = new RelaySocket(events => ({
    close: noop,
    send(text) {
      const message = JSON.parse(text) as { type: string };
      if (message.type !== 'view.sub') return;
      const { subId, view } = viewSub.parse(message);
      const patch = (value: unknown, rev = 1) => events.message(JSON.stringify({ type: 'view.patch', subId, rev, view: { name: view.name, value } }));
      if (view.name === 'workRail') {
        let rev = 0;
        updateCode = sliceCode => patch({ active: [{ ...slice, sliceCode }, held], queued: [], recent: [], playbooks: [] }, ++rev);
        updateCode('M127-2');
      }
      if (view.name === 'source') {
        subscribed.push(view.sliceId);
        patches.set(view.sliceId ?? '', patch);
        patch(view.sliceId === slice.sliceId ? (replies.shift() ?? live)() : { ...clean, worktrees: builds });
      }
    },
  }));
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  onTestFinished(() => { act(() => root.unmount()); socket.close(); });
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><LeadRail {...props} /></TooltipProvider></TransportProvider>));
  act(() => document.querySelectorAll<HTMLButtonElement>('[aria-label="Inspector"] button')[1]!.click());
  const openMenu = (label: string) => act(() => void document.querySelector(`[aria-label="Branch / Worktree: ${label}"]`)!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  openMenu('main');
  const items = () => Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.textContent);
  expect(items()).toEqual(['main', 'M127-2 · Build']);
  act(() => document.querySelector<HTMLElement>('[role="menuitem"]:last-child')!.click());
  const retry = document.querySelector<HTMLButtonElement>('[role="alert"] button');
  expect(retry?.textContent).toBe('Retry');
  act(() => retry!.click());
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(subscribed.filter(id => id === slice.sliceId)).toHaveLength(2);
  openMenu('M127-2');
  const checkout = document.querySelector<HTMLElement>('[role="menuitem"]')!;
  expect(checkout.textContent).toBe('main');
  act(() => updateCode?.('M127-1'));
  expect(document.querySelector('[aria-label^="Branch / Worktree:"]')?.textContent).toBe('M127-1');
  expect(document.querySelector('[role="menuitem"]:last-child')?.textContent).toBe('M127-1 · Build');
  act(() => checkout.click());
  expect(document.querySelector('[aria-label="Branch / Worktree: main"]')).not.toBeNull();
  openMenu('main');
  act(() => document.querySelector<HTMLElement>('[role="menuitem"]:last-child')!.click());
  expect(document.querySelector('[aria-label="Branch / Worktree: M127-1"]')).not.toBeNull();
  builds = [];
  act(() => patches.get(slice.sliceId)!(failed(), 2));
  expect(document.querySelector('[aria-label="Branch / Worktree: main"]')).not.toBeNull();
  openMenu('main');
  expect(items()).toEqual(['main']);
  act(() => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
});

test('Agents offers Open Work in a centered page state only after work loads', async () => {
  const wire = mountRail();
  const state = () => document.querySelector('aside [data-empty-state="page"]');
  expect(state()).toBeNull();
  await wire.show('workRail', { active: [], queued: [], recent: [], playbooks: [] });
  expect(state()?.textContent).toContain('All quiet');
  const button = state()?.querySelector('button');
  expect(button?.textContent).toBe('Open Work');
  const previous = location.href;
  try {
    act(() => button!.click());
    expect(location.hash).toBe('#/p/p/work');
  } finally {
    history.replaceState(null, '', previous);
  }
});

test('the phone inspector subscribes only on activation and retries a failed view', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const mount = (open: boolean) => renderOnWire(<LeadActivity {...props} open={open} onOpenChange={noop} />);
  const closed = mount(false);
  expect(closed.views()).toEqual([]);
  expect(closed.calls('git.diff')).toEqual([]);
  const wire = mount(true);
  await wire.show('workRail', { active: [], queued: [], recent: [], playbooks: [] });
  const empty = document.querySelector('[role="dialog"] [data-empty-state="page"]');
  expect(empty?.parentElement?.className.split(' ')).toEqual(expect.arrayContaining(['flex', 'min-h-full', 'flex-col']));
  expect(empty?.querySelector('button')?.textContent).toBe('Open Work');
  expect(document.querySelector('[role="dialog"]')?.getAttribute('data-side')).toBe('bottom');
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="toggle-group-item"]'));
  expect(tabs.map(tab => tab.textContent)).toEqual(['Agents', 'Source', 'Terminal']);
  const [agents, source] = tabs;
  expect(agents?.dataset.state).toBe('on');
  expect(wire.views()).not.toContain('source');
  act(() => source!.click());
  await wire.failView('source', 'failed');
  act(() => document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(wire.views().filter(name => name === 'source')).toHaveLength(2);
  expect(document.querySelector('[aria-label="Reading working tree"]')).not.toBeNull();
});
