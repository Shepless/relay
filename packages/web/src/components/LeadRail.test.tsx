// @vitest-environment jsdom
import { type RunId, type SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { XL_UP } from '../ui/use-media-query';
import { LeadActivity, LeadRail } from './LeadRail';
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); localStorage.removeItem('relay.leadRail.width'); window.location.hash = ''; });
const noop = () => undefined;
const props = { projectId: 'p', runningAgents: [], leadChats: [], onOpenSlice: noop, onViewCode: noop, onOpenAgent: noop, onOpenMessage: noop, onOpenPlaybook: noop };
function desktop() { vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === XL_UP, addEventListener: noop, removeEventListener: noop })); }
function mountRail(panel: string | null = 'inbox') {
  desktop();
  window.location.hash = panel === null ? '' : `#/p/p/lead?panel=${panel}`;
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
  expect(rail.style.width).toBe('400px');
  act(() => { pointer('pointerdown', 800); pointer('pointermove', 100); });
  expect(rail.style.width).toBe('720px');
  act(() => { pointer('pointermove', 1000); pointer('pointerup', 1000); });
  expect(localStorage.getItem('relay.leadRail.width')).toBe('400');
  act(() => void handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })));
  expect(handle.getAttribute('aria-valuenow')).toBe('408');
  unmountPages();
  const restored = dock();
  expect(restored.style.width).toBe('408px');
  act(() => void restored.querySelector('[role="separator"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  expect(localStorage.getItem('relay.leadRail.width')).toBeNull();
  expect(restored.style.width).toBe('400px');
});
test('blocked storage leaves keyboard resizing available', () => {
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
  const rail = dock();
  const handle = rail.querySelector('[role="separator"]')!;
  act(() => void handle.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' })));
  expect(rail.style.width).toBe('408px');
});
const tabs = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Inspector"] button'));
const CHAT = '11111111-2222-4333-8444-555555555555' as SessionId;
const report = (entityId: string, over: object) => ({
  kind: 'chat', entityId, occurrence: '7', title: entityId, subtitle: 'Lead', occurredAt: 1, readAt: null, sessionId: CHAT,
  priority: 'high', badge: 'Reminder', canDismiss: true, canSnooze: true, alertKey: 'highReminder', actions: [{ verb: 'open', label: 'Open chat' }], ...over,
});
const inbox = { items: [report('Check the deploy', {}), report('Elsewhere', { sessionId: '99999999-2222-4333-8444-555555555555' })], counts: { high: 2, normal: 0, low: 0 }, more: [], snoozed: [] };

test('the panel opens on Agents, keeps its tab in the address and has no Source tab', async () => {
  const wire = mountRail(null);
  expect(tabs().map((tab) => tab.textContent)).toEqual(['Agents', 'Inbox', 'Terminal']);
  await wire.show('inbox', inbox);
  expect(tabs()[1]!.textContent).toBe('Inbox2 high priority');
  act(() => tabs()[1]!.click());
  expect(window.location.hash).toBe('#/p/p/lead?panel=inbox');
  act(() => tabs()[0]!.click());
  expect(window.location.hash).toBe('#/p/p/lead?panel=agents');
  await wire.show('workRail', { active: [], queued: [], playbooks: [],
    gates: [{ releaseId: 'rel-1', milestoneCode: 'M127', milestoneTitle: 'Source', version: 'v1.2.0', updatedAt: 0 }] });
  expect(document.body.textContent).toContain('All quiet'); // what waits on the owner is in the Inbox alone
  expect(wire.views()).not.toContain('source');
});

const PLAN = { sessionId: CHAT, title: 'Plan', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0 } as const;

test('a card about a Lead message goes to it, with no button to open the chat', async () => {
  desktop();
  window.location.hash = '#/p/p/lead?panel=inbox';
  const opened: Array<readonly [SessionId, number]> = [];
  const wire = renderOnWire(
    <LeadRail {...props} leadChats={[PLAN]}
      onOpenMessage={(id, ordinal) => void opened.push([id, ordinal])} />,
  );
  const question = report('31', { kind: 'question', alertKey: 'highQuestion', canDismiss: false, occurrence: '10:1', ordinal: 12, title: 'Which view first?', actions: [{ verb: 'answer', label: 'Answer', cardId: 31 }, { verb: 'open', label: 'Open chat' }] });
  await wire.show('inbox', { ...inbox, items: [...inbox.items, question] });
  const openButtons = () => Array.from(document.querySelectorAll('button')).filter((each) => each.textContent === 'Open chat');
  expect(openButtons()).toHaveLength(1); // only the chat that is not one of Lead's keeps its button
  expect(document.querySelector('[aria-label="Show in chat: Elsewhere"]')).toBeNull();
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="Show in chat: Check the deploy"]')!.click());
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="Show in chat: Which view first?"]')!.click());
  expect(opened).toEqual([[CHAT, 7], [CHAT, 12]]);
});

test('Open on a waiting or failed playbook opens it over Lead, its chat open or none, closing the phone sheet first', async () => {
  const runs = ['88888888-8888-4777-8666-555555555555', '99999999-8888-4777-8666-555555555555'] as RunId[];
  const items = [
    report(runs[0]!, { kind: 'playbook', alertKey: 'highApproval', canDismiss: false, runId: runs[0], occurrence: 'Waiting:1', actions: [{ verb: 'open', label: 'Open' }] }),
    report(runs[1]!, { kind: 'playbook', alertKey: 'highFailedRun', runId: runs[1], occurrence: 'Failed:1', sessionId: undefined, actions: [{ verb: 'retry', label: 'Open' }] }),
  ];
  const told: string[] = [];
  const pressAll = () => Array.from(document.querySelectorAll('button')).filter((each) => each.textContent === 'Open').forEach((each) => act(() => each.click()));
  const onOpenPlaybook = (runId: RunId) => void told.push(runId);
  desktop();
  window.location.hash = '#/p/p/lead?panel=inbox';
  await renderOnWire(<LeadRail {...props} leadChats={[PLAN]} onOpenPlaybook={onOpenPlaybook} />).show('inbox', { ...inbox, items });
  pressAll();
  expect(told).toEqual(runs);
  unmountPages();
  vi.unstubAllGlobals();
  told.length = 0;
  window.location.hash = '#/p/p/lead?panel=inbox';
  await renderOnWire(<LeadActivity {...props} open onOpenChange={(open) => void told.push(`open: ${open}`)} onOpenPlaybook={onOpenPlaybook} />).show('inbox', { ...inbox, items: items.slice(0, 1) });
  pressAll();
  expect(told).toEqual(['open: false', runs[0]]);
});

test('further waiting items page in place, and a moved boundary drops the page it was read from', async () => {
  const wire = mountRail();
  const press = (label: string) => act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === label)!.click());
  const further = { source: 'question', at: 9, id: '9' };
  const listed = () => document.querySelector('[aria-label="Older"]')?.textContent ?? '';
  await wire.show('inbox', { ...inbox, items: [], more: [further] });
  press('Show older questions');
  await wire.show('inbox', { ...inbox, items: [report('Long ago', {})], more: [{ ...further, at: 5 }] }); // the page just subscribed to
  expect(listed()).toContain('Long ago');
  press('Next');
  expect(listed()).not.toContain('Long ago');
  press('Previous');
  await wire.show('inbox', { ...inbox, items: [report('Long ago', {})], more: [] });
  expect(listed()).toContain('Long ago');
  press('Previous');
  expect(listed()).toBe('');
});

test('the phone sheet subscribes only once opened, on the tab the address names', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  window.location.hash = '#/p/p/lead?panel=agents';
  const mount = (open: boolean) => renderOnWire(<LeadActivity {...props} open={open} onOpenChange={noop} />);
  expect(mount(false).views()).toEqual([]);
  const wire = mount(true);
  expect(wire.views()).toContain('workRail');
  expect(document.querySelector('[data-slot="toggle-group-item"][data-state="on"]')?.textContent).toBe('Agents');
  // the tabs share the close button's row, and the sheet is still named for screen readers
  const head = document.querySelector('[data-slot="sheet-head"]')!;
  expect(head.querySelector('[aria-label="Inspector"]')!.parentElement!.parentElement!.querySelector('[aria-label="Close"]')).not.toBeNull();
  expect(head.querySelector('[data-slot="sheet-title"]')!.classList).toContain('sr-only');
});
