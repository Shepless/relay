// @vitest-environment jsdom
import { type RunId, type SessionId } from '@relay-v3/contract';
import { PARITY_VIEW } from '@relay-v3/contract/testing';
import { act } from 'react';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { renderOnWire, unmountPages, pageRoot } from '../transport/fake-wire';
import { XL_UP } from '../ui/use-media-query';
import { closeSettings, parseHash, useLocation } from '../layouts/nav';
import { LeadActivity, LeadRail, useLeadPanel } from './LeadRail';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { AgentTranscriptSlideOver } from './AgentTranscriptSlideOver';
import { type RunningAgent } from './lead-chat-state';
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); localStorage.removeItem('relay.leadRail.width'); window.location.hash = ''; });
const noop = () => undefined;
const props = { projectId: 'p', runningAgents: [], leadChats: [], onOpenSlice: noop, onOpenAgent: noop, onOpenMessage: noop, onOpenPlaybook: noop };
function desktop() { vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === XL_UP, addEventListener: noop, removeEventListener: noop })); }
function mountRail() {
  desktop();
  window.location.hash = '#/p/p/lead';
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
  const wire = mountRail();
  expect(tabs().map((tab) => tab.textContent)).toEqual(['Agents0 running', 'Terminal']);
  expect(wire.views()).not.toContain('inbox');
  act(() => tabs()[1]!.click());
  expect(window.location.hash).toBe('#/p/p/lead?panel=terminal');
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
    <LeadActivity {...props} open onOpenChange={noop} leadChats={[PLAN]}
      onOpenMessage={(id, ordinal) => void opened.push([id, ordinal])} />,
  );
  const question = report('31', { kind: 'question', alertKey: 'highQuestion', canDismiss: false, occurrence: '10:1', ordinal: 12, title: 'Which view first?', actions: [{ verb: 'answer', label: 'Answer', cardId: 31 }, { verb: 'open', label: 'Open chat' }] });
  await wire.show('inbox', { ...inbox, items: [...inbox.items, question], more: [{ source: 'question', at: 9, id: '9' }] });
  const openButtons = () => Array.from(document.querySelectorAll('button')).filter((each) => each.textContent === 'Open chat');
  expect(openButtons()).toHaveLength(1); // only the chat that is not one of Lead's keeps its button
  expect(document.querySelector('[aria-label="Show in chat: Elsewhere"]')).toBeNull();
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="Show in chat: Check the deploy"]')!.click());
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="Show in chat: Which view first?"]')!.click());
  act(() => Array.from(document.querySelectorAll('button')).find(each => each.textContent === 'Show older questions')!.click());
  await wire.show('inbox', { ...inbox, items: [{ ...question, entityId: '21', title: 'Older question', ordinal: 5 }] });
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="Show in chat: Older question"]')!.click());
  expect(opened).toEqual([[CHAT, 7], [CHAT, 12], [CHAT, 5]]);
});

test('Open closes the Inbox and shows the held slice over Lead', async () => {
  window.location.hash = '#/p/p/lead?panel=inbox';
  const sliceId = '11111111-1111-4111-8111-111111111111';
  const events: string[] = [];
  const wire = renderOnWire(<LeadActivity {...props} open onOpenChange={open => { if (!open) events.push('closed'); }}
    onOpenSlice={id => events.push(id)} />);
  await wire.show('inbox', { ...inbox, items: [report(sliceId, { kind: 'slice', sliceId, alertKey: 'highHeldBuild', canDismiss: false, sessionId: undefined, actions: [{ verb: 'open', label: 'Open' }] })] });
  act(() => Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Open')!.click());
  expect(events).toEqual(['closed', sliceId]);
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
  await renderOnWire(<LeadActivity {...props} open onOpenChange={noop} leadChats={[PLAN]} onOpenPlaybook={onOpenPlaybook} />).show('inbox', { ...inbox, items });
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
  window.location.hash = '#/p/p/lead?panel=inbox';
  const wire = renderOnWire(<LeadActivity {...props} open onOpenChange={noop} />);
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

test('the phone sheet subscribes only once opened and shows the named panel without tabs', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  window.location.hash = '#/p/p/lead?panel=agents';
  const mount = (open: boolean) => renderOnWire(<LeadActivity {...props} open={open} onOpenChange={noop} />);
  expect(mount(false).views()).toEqual([]);
  const wire = mount(true);
  expect(wire.views()).toContain('workRail');
  const head = document.querySelector('[data-slot="sheet-head"]')!;
  expect(head.querySelector('[data-slot="sheet-title"]')?.textContent).toBe('Agents');
  expect(head.querySelector('[aria-label="Close"]')).not.toBeNull();
  expect(tabs()).toHaveLength(0);
});

test('Sign in opens Settings and closes the phone Inbox without losing the chat', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: noop, removeEventListener: noop }));
  window.history.replaceState(null, '', '#/p/p/lead?chat=plan&panel=inbox');
  function Phone() {
    const panel = useLeadPanel('p');
    const { settings, params } = useLocation();
    return <>
      <output>{settings?.section} {params.get('chat')}</output>
      <LeadActivity {...props} open={panel.tab !== null} onOpenChange={open => !open && panel.close()} />
    </>;
  }
  const wire = renderOnWire(<Phone />);
  await wire.show('inbox', { ...inbox, items: [] });
  await wire.show('globalInbox', PARITY_VIEW);
  const nextPop = () => new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
  const sheetClosed = nextPop();
  act(() => Array.from(document.querySelectorAll('button')).find(each => each.textContent === 'Sign in')!.click());
  await act(() => sheetClosed);
  expect(document.querySelector('output')?.textContent).toBe('subscriptions plan');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  const back = nextPop();
  act(() => closeSettings(parseHash(window.location.hash)));
  await act(() => back);
  expect(window.location.hash).toBe('#/p/p/lead?chat=plan');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

describe('AgentTranscriptSlideOver', () => {
  const agent: RunningAgent = { sessionId: '66666666-6666-4666-8666-666666666666' as RunningAgent['sessionId'], agent: 'claude', title: 'Review the **gate** card', kind: 'worker', state: 'running', startedAt: Date.now() - 65_000, endedAt: null };
  afterEach(() => { unmountPages(); vi.restoreAllMocks(); });
  function show(shown: RunningAgent | null, onClose: () => void = () => undefined) {
    let events: { opened(): void; message(text: string): void } | undefined;
    let frame: (() => void) | undefined;
    const subscriptions: string[] = [];
    const socket = new RelaySocket((handlers) => {
      events = handlers;
      return { send(text) { const message = JSON.parse(text) as { type: string; subId: string }; if (message.type === 'stream.sub') subscriptions.push(message.subId); }, close: () => undefined };
    }, { frames: { request: (callback) => ((frame = callback), 1), cancel: () => (frame = undefined) }, timer: () => () => undefined });
    act(() => events?.opened());
    const root = pageRoot();
    act(() => root.render(<TransportProvider socket={socket}><AgentTranscriptSlideOver projectId="p1" agent={shown} onClose={onClose} /></TransportProvider>));
    return {
      subscriptions,
      receive: (chunk: object) => act(() => {
        events?.message(JSON.stringify({ type: 'stream.delta', subId: subscriptions.at(-1), seq: 1, stream: { name: 'chat', chunk } }));
        frame?.();
      }),
      end: () => act(() => events?.message(JSON.stringify({ type: 'sub.error', subId: subscriptions.at(-1), error: { code: 'failed', message: 'Engine stopped' } }))),
    };
  }
  test('a watched agent opens as an inspector sheet: its title, brand, state and elapsed time under it, a read-only feed with no composer, and Close', () => {
    let closed = 0;
    show(agent, () => void (closed += 1));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement; // a definite height below md, so the virtual feed has room
    const header = dialog.querySelector('header') as HTMLElement;
    expect(document.activeElement).toBe(header.querySelector('h2'));
    expect(dialog.querySelector('[aria-label="Loading transcript"]')).not.toBeNull();
    expect(dialog.querySelector('textarea')).toBeNull();
    act(() => (header.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click());
    act(() => header.querySelector<HTMLButtonElement>('button[aria-label^="Back"]')!.click());
    expect(closed).toBe(2);
  });
  test('Telemetry formats turn model and effort names via ModelBadge with raw slug tooltip', () => {
    const wire = show(agent);
    wire.receive({
      items: [{ kind: 'assistant_message', id: 1, ordinal: 1, turnId: 1, at: 1, streaming: false, text: 'Hi' }],
      turnMeta: [{
        turnId: 1, runner: 'agy', model: 'gemini-helium', effort: 'xhigh', state: 'done',
        startedAt: 1, endedAt: 2, activeMs: 1, waitMs: 0,
        inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0,
        contextUsed: null, contextSize: null, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null,
      }],
      more: false,
    });
    const header = document.querySelector('[role="dialog"] header')!;
    expect(header.querySelector('[title="gemini-helium"]')?.textContent).toBe('Gemini Helium');
    expect(header.textContent).toContain('Gemini Helium · XHigh');
  });

  test('Reconnect starts a fresh subscription after the server ends the stream', () => {
    const wire = show(agent);
    wire.end();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Something went wrong on Relay’s side.');
    act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Reconnect')!.click());
    expect(new Set(wire.subscriptions).size).toBe(2);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });
});
