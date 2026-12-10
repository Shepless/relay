// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { ProjectTriggers } from './ProjectTriggers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly projectId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string; readonly projectId?: string } };

const roots: Root[] = [];

/** `ProjectTriggers` for project `p1` on a fake wire: `calls` reads a call's inputs, `answer`/`fail` settle its latest call, `show` pushes a view. */
function render() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><ProjectTriggers projectId="p1" /></TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  let rev = 0;
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    views: () => sent.flatMap((message) => (message.view === undefined ? [] : [message.view])),
    calls: (name: string) => named(name).map((message) => ({ input: message.call?.input, projectId: message.projectId })),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev: (rev += 1), view: { name, value } }),
  };
}

const EVENT_ID = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const CRON_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const RUN = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const trigger = (triggerId: string, more: object) => ({
  triggerId, name: '', workflowSlug: 'research', objective: 'Why did it fail?', eventKind: null, cron: null, enabled: true, cooldownMs: 0, lastFiredAt: null, lastRunId: null,
  lastRunStatus: null, nextFireAt: null, lastReadAt: null, unread: false, createdAt: 1, updatedAt: 1, ...more,
});
const EVENT = trigger(EVENT_ID, { eventKind: 'baseline_failed' });
const CRON = trigger(CRON_ID, { workflowSlug: 'architecture', objective: 'Weekly review', cron: '0 9 * * 1', lastFiredAt: 1_796_637_600_000, lastRunId: RUN });
const workflow = (slug: keyof typeof DEFAULT_WORKFLOW_TEMPLATES) => ({ workflow: { id: `w-${slug}`, ...DEFAULT_WORKFLOW_TEMPLATES[slug] }, scope: 'global', overridden: false });
// a delivery workflow is no choice: a trigger starts only thinking workflows
const WORKFLOWS = { workflows: [workflow('feature'), workflow('research'), workflow('architecture')] };

const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const pill = (text: string) => button(text, sheet());
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const row = (text: string) => Array.from(document.querySelectorAll<HTMLElement>('li')).find((each) => each.textContent?.includes(text)) as HTMLElement;
const control = (label: string) => document.getElementById(Array.from(document.querySelectorAll('label')).find((each) => each.textContent === label)?.htmlFor ?? '') as HTMLInputElement | HTMLTextAreaElement;
const type = (label: string, text: string) =>
  act(() => {
    const input = control(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const openSelect = (label: string) => act(() => void control(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const choose = (text: string) => act(() => options().find((option) => option.textContent === text)?.click());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T01:00:00Z')); // a Thursday
});
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.useRealTimers();
});

test('toggle, Run now, Delete, Edit and Add send exact triggers.* payloads for the project; a bad cron blocks Save and a good one previews its next UTC run', async () => {
  const screen = render();
  await screen.show('triggers', { triggers: [EVENT, CRON], unreadCount: 0 });
  await screen.show('projectWorkflows', WORKFLOWS);
  expect(screen.views()).toEqual([{ name: 'triggers', projectId: 'p1' }, { name: 'projectWorkflows', projectId: 'p1' }]);
  expect(row('Research').textContent).toContain('The baseline check fails');
  expect(row('Architecture').textContent).toContain('0 9 * * 1 UTC');

  click('Enable Research trigger', row('Research'));
  await screen.answer('triggers.toggle', { ok: true });
  click('Run now', row('Research'));
  await screen.answer('triggers.test', { runId: RUN });
  expect(document.body.textContent).toContain('Run started');
  click('Delete', row('Architecture'));
  click('Confirm delete', row('Architecture'));
  await screen.answer('triggers.remove', { ok: true });
  expect(screen.calls('triggers.toggle')).toEqual([{ input: { triggerId: EVENT_ID, enabled: false }, projectId: 'p1' }]);
  expect(screen.calls('triggers.test')).toEqual([{ input: { triggerId: EVENT_ID }, projectId: 'p1' }]);
  expect(screen.calls('triggers.remove')).toEqual([{ input: { triggerId: CRON_ID }, projectId: 'p1' }]);

  click('Edit', row('Research'));
  expect(control('Objective').value).toBe('Why did it fail?');
  click('1 hour', sheet());
  click('Save', sheet());
  await screen.fail('triggers.save', 'unknown workflow');
  expect(sheet().textContent).toContain('Not saved: unknown workflow'); // the sheet stays for another try
  click('Cancel', sheet());
  expect(sheet()).toBeNull();

  click('Add trigger');
  openSelect('Workflow');
  expect(options().map((option) => option.textContent)).toEqual(['Research', 'Architecture']);
  choose('Architecture');
  type('Objective', '  Check the weekly build  ');
  click('On a schedule', sheet());
  expect(sheet().querySelector('[role="status"]')?.textContent).toBe('Every day at 09:00 UTC · 0 9 * * *Next 2026-12-10 09:00 UTC · 2026-12-11 09:00 UTC · 2026-12-12 09:00 UTC');
  click('Custom', sheet());
  expect(control('Cron expression').value).toBe('0 9 * * *'); // Custom starts from the schedule being left
  type('Cron expression', '61 * * * *');
  expect(sheet().querySelector('[role="alert"]')?.textContent).toContain('minute');
  expect(button('Save', sheet()).disabled).toBe(true);
  type('Cron expression', '0 9 * * 1');
  expect(sheet().querySelector('[role="status"]')?.textContent).toBe('Every Mon at 09:00 UTCNext 2026-12-14 09:00 UTC · 2026-12-21 09:00 UTC · 2026-12-28 09:00 UTC'); // the words, without repeating the cron being typed
  click('Weekly', sheet());
  expect(pill('Mon').getAttribute('aria-pressed')).toBe('true'); // the cron read back into the builder
  click('Mon', sheet());
  expect(sheet().querySelector('[role="alert"]')?.textContent).toBe('Pick at least one day');
  expect(button('Save', sheet()).disabled).toBe(true);
  act(() => pill('Mon').focus());
  act(() => void pill('Mon').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(pill('Sun'));
  click('Wed', sheet());
  click('Sun', sheet());
  type('Hour (UTC)', ''); // Backspace on one digit clears the field rather than snapping back
  expect(control('Hour (UTC)').value).toBe('');
  type('Hour (UTC)', '95'); // out of range: kept as typed, not committed, until the field is left
  expect(control('Hour (UTC)').value).toBe('95');
  expect(sheet().querySelector('[role="status"]')?.textContent).toContain('at 09:00 UTC');
  act(() => void control('Hour (UTC)').dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  expect(control('Hour (UTC)').value).toBe('23');
  type('Hour (UTC)', '7');
  type('Minute', '30');
  expect(sheet().querySelector('[role="status"]')?.textContent).toContain('Every Wed, Sun at 07:30 UTC · 30 7 * * 0,3Next 2026-12-13 07:30 UTC');
  click('Custom', sheet());
  expect(control('Cron expression').value).toBe('30 7 * * 0,3');
  type('Cron expression', '0 9 * * 1');
  click('Weekly', sheet());
  expect(pill('Mon').getAttribute('aria-pressed')).toBe('true');
  expect(sheet().querySelector('[role="status"]')?.textContent).toContain('Next 2026-12-14 09:00 UTC');
  click('Save', sheet());
  await screen.answer('triggers.save', { triggerId: CRON_ID });
  expect(sheet()).toBeNull();
  expect(screen.calls('triggers.save')).toEqual([
    { input: { on: 'event', eventKind: 'baseline_failed', triggerId: EVENT_ID, name: '', workflowSlug: 'research', objective: 'Why did it fail?', cooldownMs: 3_600_000 }, projectId: 'p1' },
    { input: { on: 'cron', cron: '0 9 * * 1', name: '', workflowSlug: 'architecture', objective: 'Check the weekly build', cooldownMs: 0 }, projectId: 'p1' },
  ]);
});

test('it shows loading and empty reads, each last run as a badge, and stays inside 390px with no hardcoded colours', async () => {
  const screen = render();
  expect(document.querySelector('.animate-pulse')).not.toBeNull();
  await screen.show('triggers', { triggers: [], unreadCount: 0 });
  expect(document.body.textContent).toContain('No triggers yet');

  await screen.show('triggers', { triggers: [EVENT, CRON], unreadCount: 0 });
  expect(['baseline', 'Weekly'].map((text) => row(text).querySelector('[data-slot="badge"]')?.getAttribute('data-tone'))).toEqual(['planned', 'completed']);
  expect(row('baseline').querySelector('[data-slot="badge"]')?.textContent).toBe('Never run');
  expect(row('Weekly').querySelector('[data-slot="badge"]')?.textContent).toMatch(/^Ran /);

  // no horizontal overflow: names truncate, the objective wraps and clamps, and the actions wrap onto the next line
  const html = document.body.innerHTML;
  expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|\b(?:bg|text|border)-(?:red|green|blue|yellow|orange|gray|slate|zinc|white|black)\b/);
  const item = row('baseline');
  expect(Array.from(item.querySelectorAll('span[title]')).every((name) => name.className.includes('truncate'))).toBe(true);
  expect(item.querySelector('p')?.className).toContain('break-words');
  expect(button('Run now', item).parentElement?.parentElement?.className).toContain('flex-wrap');
});
