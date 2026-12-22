// @vitest-environment jsdom
import { viewSub, type SessionId, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { XL_UP } from '../ui/use-media-query';
import { TooltipProvider } from '../ui/tooltip';
import { LeadActivity, LeadRail } from './LeadRail';
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); localStorage.removeItem('relay.leadRail.width'); });
const noop = () => undefined;
const props = { projectId: 'p', needs: [], runningAgents: [], leadChats: [], onOpenSlice: noop, onOpenAgent: noop, onOpenChat: noop, onOpenPlaybook: noop };
function desktop() { vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === XL_UP, addEventListener: noop, removeEventListener: noop })); }
function mountRail() {
  desktop();
  return renderOnWire(<LeadRail {...props} />);
}
function dock() {
  mountRail();
  return document.querySelector<HTMLElement>('aside[aria-label="Lead panel"]')!;
}
test('the left separator clamps pointer drags and restores keyboard changes after remount', () => {
  localStorage.setItem('relay.leadRail.width', 'invalid');
  const rail = dock();
  const handle = rail.querySelector<HTMLElement>('[role="separator"][aria-orientation="vertical"]')!;
  handle.setPointerCapture = noop;
  const pointer = (type: string, clientX: number) => void handle.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1 }));
  expect(rail.style.width).toBe('340px');
  act(() => { pointer('pointerdown', 800); pointer('pointermove', 100); });
  expect(rail.style.width).toBe('720px');
  act(() => { pointer('pointermove', 1000); pointer('pointerup', 1000); });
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
const clean = { source: 'worktree', worktree: { path: '/repo', branch: 'main' }, baseCommit: null, headCommit: null,
  files: [], slices: [], totalFiles: 0, truncatedFiles: false, totalAdditions: 0, totalDeletions: 0 };
const build = (sliceId: SliceId) => ({ sliceId, title: 'Build', code: 'M127/01', branch: 'relay/build' });
test('Source renders pushed revisions without focus reads and resubscribes after leaving', async () => {
  const wire = mountRail();
  const [agents, source] = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Inspector"] button'));
  expect(wire.views()).not.toContain('source');
  act(() => source!.click());
  await wire.show('source', clean);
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
const slice = { ...base, milestoneId: '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b', milestoneCode: 'M127', milestoneTitle: 'Source', queuedSeq: null, updatedAt: 0 };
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
  const socket = new RelaySocket(events => ({
    close: noop,
    send(text) {
      const message = JSON.parse(text) as { type: string };
      if (message.type !== 'view.sub') return;
      const { subId, view } = viewSub.parse(message);
      const patch = (value: unknown, rev = 1) => events.message(JSON.stringify({ type: 'view.patch', subId, rev, view: { name: view.name, value } }));
      if (view.name === 'workRail') {
        let rev = 0;
        updateCode = sliceCode => patch({ active: [{ ...slice, sliceCode }, held], queued: [], recent: [], playbooks: [], gates: [] }, ++rev);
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
  act(() => updateCode?.('M127-1'));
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
test('an approval gate is listed from workRail, and opening the rail sends no releases subscription', async () => {
  const wire = mountRail();
  await wire.show('workRail', { active: [], queued: [], recent: [], playbooks: [],
    gates: [{ releaseId: 'rel-1', milestoneCode: 'M127', milestoneTitle: 'Source', version: 'v1.2.0', updatedAt: 0 }] });
  expect(document.querySelector('section[aria-label="Needs you"]')?.textContent).toContain('Approve release v1.2.0');
  expect(wire.views()).not.toContain('releases');
});
test('the phone inspector subscribes only on activation and retries a failed view', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const mount = (open: boolean) => renderOnWire(<LeadActivity {...props} open={open} onOpenChange={noop} />);
  const closed = mount(false);
  expect(closed.views()).toEqual([]);
  expect(closed.calls('git.diff')).toEqual([]);
  const wire = mount(true);
  await wire.show('workRail', { active: [], queued: [], recent: [], playbooks: [], gates: [] });
  const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="toggle-group-item"]'));
  const [agents, source] = tabs;
  expect(agents?.dataset.state).toBe('on');
  expect(wire.views()).not.toContain('source');
  act(() => source!.click());
  await wire.failView('source', 'failed');
  act(() => document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(wire.views().filter(name => name === 'source')).toHaveLength(2);
  expect(document.querySelector('[aria-label="Reading working tree"]')).not.toBeNull();
});
test('chat need rows pass jump targets on click and dismiss via chat.inbox without opening the chat', async () => {
  desktop();
  const chatId = '11111111-2222-4333-8444-555555555555' as SessionId;
  const opened: Array<readonly [SessionId, { readonly itemId: number; readonly ordinal: number } | undefined]> = [];
  const wire = renderOnWire(
    <LeadRail
      {...props}
      leadChats={[{ sessionId: chatId, title: 'Plan', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0 }]}
      needs={[
        { id: 'n-chat', sessionId: chatId, sliceId: null, title: 'Pick a theme', at: 0, itemId: 12, ordinal: 7 },
        { id: 'n-slice', sessionId: null, sliceId: slice.sliceId, title: 'Approve slice', at: 0 },
      ]}
      onOpenChat={(id, target) => void opened.push([id, target])}
    />,
  );
  await wire.show('workRail', { active: [], queued: [], recent: [], playbooks: [], gates: [] });
  const rows = Array.from(document.querySelectorAll<HTMLElement>('section[aria-label="Needs you"] [role="button"]'));
  const chatRow = rows.find((row) => row.textContent?.includes('Pick a theme'))!;
  const sliceRow = rows.find((row) => row.textContent?.includes('Approve slice'))!;
  expect(sliceRow.querySelector('button[aria-label="Dismiss"]')).toBeNull();
  const dismiss = chatRow.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!;
  act(() => dismiss.click());
  expect(opened).toEqual([]);
  expect(wire.calls('chat.inbox')).toEqual([{ op: 'dismiss', needId: 'n-chat' }]);
  act(() => chatRow.click());
  expect(opened).toEqual([[chatId, { itemId: 12, ordinal: 7 }]]);
});
