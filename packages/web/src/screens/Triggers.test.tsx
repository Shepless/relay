// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { Triggers } from './Triggers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly projectId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };

const roots: Root[] = [];

/** `Triggers` for project `p1` on a fake wire: `calls` reads a call's inputs, `answer` settles its latest call, `show` pushes a view, `end` ends one. */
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
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Triggers projectId="p1" /></TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  let rev = 0;
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const subOf = (name: string) => sent.findLast((message) => message.type === 'view.sub' && message.view?.name === name)?.subId;
  return {
    subs: (name: string) => sent.filter((message) => message.type === 'view.sub' && message.view?.name === name).length,
    calls: (name: string) => named(name).map((message) => ({ input: message.call?.input, projectId: message.projectId })),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: subOf(name), rev: (rev += 1), view: { name, value } }),
    end: (name: string) => say({ type: 'sub.error', subId: subOf(name), error: { code: 'failed', message: 'The project engine stopped' } }),
  };
}

const EVENT_ID = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const CRON_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const RUN = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const OLD_RUN = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a';
const NEXT_RUN = '3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b';
const SESSION = '4f5a6b7c-8d9e-4f0a-9b2c-3d4e5f6a7b8c';
const NOW = Date.parse('2026-12-10T01:00:00Z');

const trigger = (triggerId: string, more: object) => ({
  triggerId, name: '', workflowSlug: 'research', objective: 'Why did it fail?', eventKind: null, cron: null, enabled: true, cooldownMs: 0, lastFiredAt: null, lastRunId: null,
  lastRunStatus: null, nextFireAt: null, lastReadAt: null, unread: false, createdAt: 1, updatedAt: 1, ...more,
});
const EVENT = trigger(EVENT_ID, { eventKind: 'baseline_failed', cooldownMs: 900_000, lastFiredAt: NOW - 60_000, lastRunId: RUN, lastRunStatus: 'running', unread: true });
const CRON = trigger(CRON_ID, { name: 'Weekly review', workflowSlug: 'architecture', objective: 'Review the week', cron: '0 9 * * 1', lastRunStatus: 'completed', nextFireAt: Date.parse('2026-12-14T09:00:00Z') });
const workflow = (slug: keyof typeof DEFAULT_WORKFLOW_TEMPLATES) => ({ workflow: { id: `w-${slug}`, ...DEFAULT_WORKFLOW_TEMPLATES[slug] }, scope: 'global', overridden: false });
const WORKFLOWS = { workflows: [workflow('feature'), workflow('research'), workflow('architecture')] };

const step = (more: object) => ({ name: 'research', type: 'agent', status: 'running', sessionId: SESSION, artifacts: [], summary: null, startedAt: NOW - 60_000, endedAt: null, ...more });
const run = (runId: string, more: object) => ({
  runId, state: 'completed', createdAt: NOW - 60_000, endedAt: null, durationMs: null, costUsd: 0.25, costSource: 'reported', unread: false, steps: [],
  error: null, reportPath: null, reportMarkdown: null, reportTruncated: false, ...more,
});
const RUNNING = run(RUN, {
  state: 'running', unread: true, reportPath: 'reports/triage.md', reportMarkdown: '# Findings\n\nThe **culprit** is a91c3e2.',
  steps: [step({ artifacts: [{ type: 'design', title: 'Fix sketch', path: 'designs/fix.html' }] })],
});
const FAILED = run(OLD_RUN, { state: 'failed', createdAt: NOW - 86_400_000, endedAt: NOW - 86_000_000, durationMs: 400_000, costSource: 'estimated', error: 'Runner hit its usage window' });

const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
const press = (row: Element | undefined) => act(() => (row as HTMLElement | undefined)?.click());
/** The desktop rail's rows. */
const rows = () => Array.from(document.querySelectorAll<HTMLElement>('aside [role="button"]'));
/** The rows of the panel headed `title`. */
const panelRows = (title: string) => {
  const panel = Array.from(document.querySelectorAll('section')).find((each) => each.querySelector('header')?.textContent?.startsWith(title));
  return Array.from(panel?.querySelectorAll<HTMLElement>('[role="button"]') ?? []);
};
/** Every pressable row on the page: on a phone, the list's rows. */
const pressables = () => Array.from(document.querySelectorAll<HTMLElement>('[role="button"]'));
const heading = () => document.querySelector('h2')?.textContent;
const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
/** A sheet field's control, found by its label. */
const field = (label: string) => Array.from(document.querySelectorAll('label')).find((each) => each.querySelector('span')?.textContent === label)?.querySelector('input, textarea') as HTMLInputElement;
/** Opens a ⋯ menu the way a keyboard does (Radix opens on pointer down or Enter, never on a bare click). */
const openMenu = (label: string) => act(() => void button(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const menuItem = (text: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((each) => each.textContent?.startsWith(text));
const phone = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({ matches, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.location.hash = '#/p/p1/triggers';
  phone(false);
  // FileCard reads each kept file's type and size by HEAD
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/markdown', 'content-length': '120' }) })));
});
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.useRealTimers();
  window.location.hash = '';
  vi.unstubAllGlobals();
  delete (window as Partial<Window>).matchMedia;
});

test('desktop lists each trigger in the rail beside the first one picked, and its Enable, Edit and Delete act on it; no hardcoded colours', async () => {
  const screen = render();
  expect(document.querySelector('[aria-label="Loading triggers"]')).not.toBeNull();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT, CRON], unreadCount: 1 });

  const [event, cron] = rows() as [HTMLElement, HTMLElement];
  expect([event, cron].map((row) => row.querySelector('[data-tone]')?.getAttribute('data-tone'))).toEqual(['building', 'completed']);
  expect([event, cron].map((row) => row.querySelector('[aria-label="Unread"]') !== null)).toEqual([true, false]);
  expect(event.textContent).toContain('The baseline check fails');
  expect(cron.textContent).toContain('Weekly review');
  expect(cron.textContent).toContain('Every Mon at 09:00 UTC');
  // the first trigger is picked; its workflow is in its facts
  expect(event.getAttribute('aria-current')).toBe('true');
  expect(heading()).toBe('Research');
  expect(document.body.textContent).toContain('Research');

  click('Enable Weekly review', cron);
  expect(screen.calls('triggers.toggle')).toEqual([{ input: { triggerId: CRON_ID, enabled: false }, projectId: 'p1' }]);

  await press(cron);
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${CRON_ID}`);
  expect(heading()).toBe('Weekly review');
  expect(document.body.textContent).toContain('2026-12-14 09:00 UTC');
  click('Edit');
  expect(sheet()?.textContent).toContain('Edit trigger');
  expect(field('Name').value).toBe('Weekly review');
  click('Cancel', sheet() as HTMLElement);

  openMenu('Trigger actions');
  await act(async () => menuItem('Delete')?.click());
  click('Confirm delete');
  expect(screen.calls('triggers.remove')).toEqual([{ input: { triggerId: CRON_ID }, projectId: 'p1' }]);
  // once the view drops it, the pane falls back to the first trigger
  await screen.show('triggers', { triggers: [EVENT], unreadCount: 1 });
  expect(heading()).toBe('Research');

  expect(document.body.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|\b(?:bg|text|border)-(?:red|green|blue|yellow|orange|gray|slate|zinc|white|black)\b/);
});

test("the output pane marks a trigger read once per run, reads its runs again as its last run changes, and shows a run's report, files, steps and Stop", async () => {
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT], unreadCount: 1 });
  expect(screen.calls('triggers.markRead')).toEqual([{ input: { triggerId: EVENT_ID }, projectId: 'p1' }]);
  expect(screen.calls('triggers.runs')).toEqual([{ input: { triggerId: EVENT_ID, limit: 10 }, projectId: 'p1' }]);
  expect(document.querySelector('[aria-label="Reading its runs"]')).not.toBeNull();

  await screen.answer('triggers.runs', { runs: [RUNNING, FAILED] });
  const output = () => document.querySelector<HTMLElement>('article[aria-label="Run output"]') as HTMLElement;
  expect(output().querySelector('h1')?.textContent).toBe('Findings');
  expect(output().textContent).toContain('triage.md');
  expect(output().textContent).toContain('fix.html');
  expect(panelRows('Run history')).toHaveLength(2);
  expect(panelRows('Run history').map((row) => row.querySelector('[aria-label="Unread"]') !== null)).toEqual([true, false]);

  click('Stop', output());
  expect(screen.calls('pipeline.stop')).toEqual([{ input: { target: 'run', runId: RUN }, projectId: 'p1' }]);
  click('Open research transcript', output());
  expect(Array.from(document.querySelectorAll('[role="dialog"]')).some((dialog) => dialog.textContent?.includes('Research · research'))).toBe(true);

  // an older run, picked, shows why it failed
  await press(panelRows('Run history')[1]);
  expect(output().querySelector('[role="alert"]')?.textContent).toBe('Runner hit its usage window');

  // the same trigger again is no new read; Run now and a new last run read the runs again and mark that run read
  await screen.show('triggers', { triggers: [{ ...EVENT }], unreadCount: 1 });
  expect(screen.calls('triggers.markRead')).toHaveLength(1);
  expect(screen.calls('triggers.runs')).toHaveLength(1);
  click('Run now');
  expect(screen.calls('triggers.test')).toEqual([{ input: { triggerId: EVENT_ID }, projectId: 'p1' }]);
  await screen.answer('triggers.test', { runId: NEXT_RUN });
  expect(screen.calls('triggers.runs')).toHaveLength(2);
  await screen.show('triggers', { triggers: [{ ...EVENT, lastRunId: NEXT_RUN }], unreadCount: 1 });
  expect(screen.calls('triggers.markRead')).toHaveLength(2);
  expect(screen.calls('triggers.runs')).toHaveLength(3);
});

test('a run parked at its gate shows Waiting for approval with the gate controls, which answer pipeline.resolve for that run and lock while it is out', async () => {
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [{ ...EVENT, lastRunStatus: 'awaiting_gate' }], unreadCount: 0 });
  const parked = run(RUN, { state: 'awaiting_gate', steps: [step({ name: 'research', status: 'succeeded' }), step({ name: 'approve', type: 'gate', status: 'waiting', sessionId: null })] });
  await screen.answer('triggers.runs', { runs: [parked] });
  const output = document.querySelector<HTMLElement>('article[aria-label="Run output"]') as HTMLElement;
  expect(Array.from(output.querySelectorAll('[data-tone="needs_user"]')).map((each) => each.textContent).filter(Boolean)).toEqual(['Needs you', 'Waiting for approval']);
  expect(output.textContent).not.toContain('Working on it');

  const note = output.querySelector('textarea') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, 'Go ahead');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click('Approve & continue', output);
  expect(screen.calls('pipeline.resolve')).toEqual([{ input: { of: 'playbookGate', runId: RUN, approve: true, note: 'Go ahead' }, projectId: 'p1' }]);
  expect(button('Stop', output).disabled).toBe(true);
});

test('Redo at a parked gate sends the step before it back with the note, through pipeline.resolve', async () => {
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [{ ...EVENT, lastRunStatus: 'awaiting_gate' }], unreadCount: 0 });
  await screen.answer('triggers.runs', { runs: [run(RUN, { state: 'awaiting_gate', steps: [step({ name: 'research', status: 'succeeded' }), step({ name: 'approve', type: 'gate', status: 'waiting', sessionId: null })] })] });
  const output = document.querySelector<HTMLElement>('article[aria-label="Run output"]') as HTMLElement;
  const note = output.querySelector('textarea') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, 'Dig deeper');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click('Redo research', output);
  expect(screen.calls('pipeline.resolve')).toEqual([{ input: { of: 'playbookGate', runId: RUN, approve: false, note: 'Dig deeper', revise: true }, projectId: 'p1' }]);
});

test('an open run is read again after Stop or an answered gate, and as the live rail shows its steps move; an unchanged rail reads nothing', async () => {
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT], unreadCount: 0 });
  await screen.answer('triggers.runs', { runs: [RUNNING] });
  const output = () => document.querySelector<HTMLElement>('article[aria-label="Run output"]') as HTMLElement;
  const railOf = (status: string) => ({
    active: [], queued: [], recent: [],
    playbooks: [{ runId: RUN, workflowSlug: 'research', title: 'Research', objective: 'o', state: 'running', error: null, createdAt: 1, updatedAt: 2, steps: [{ name: 'research', type: 'agent', output: 'report', status, sessionId: null, artifacts: [], startedAt: 1, endedAt: null }] }],
  });
  await screen.show('workRail', railOf('running'));
  expect(screen.calls('triggers.runs')).toHaveLength(1);
  await screen.show('workRail', railOf('running'));
  expect(screen.calls('triggers.runs')).toHaveLength(1);
  await screen.show('workRail', railOf('waiting'));
  expect(screen.calls('triggers.runs')).toHaveLength(2);

  click('Stop', output());
  await screen.answer('pipeline.stop', { ok: true });
  expect(screen.calls('triggers.runs')).toHaveLength(3);

  await screen.answer('triggers.runs', { runs: [run(RUN, { state: 'awaiting_gate', steps: [step({ name: 'research', status: 'succeeded' }), step({ name: 'approve', type: 'gate', status: 'waiting', sessionId: null })] })] });
  click('Approve & continue', output());
  await screen.answer('pipeline.resolve', { ok: true });
  expect(screen.calls('triggers.runs')).toHaveLength(4);
});

test('a failed read offers Retry, and an empty project offers starters that open the sheet prefilled and save only when asked', async () => {
  const screen = render();
  await screen.end('triggers');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not read triggers');
  click('Retry');
  expect(screen.subs('triggers')).toBe(2);

  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [], unreadCount: 0 });
  const starters = panelRows('Start from an example');
  expect(starters.map((each) => each.querySelector('.label')?.textContent)).toEqual(['Baseline failure triage', 'Preview health watch', 'Weekly architecture check', 'Living Doc drift']);
  await press(starters[2]);
  expect(field('Name').value).toBe('Weekly architecture check');
  expect(screen.calls('triggers.save')).toEqual([]);
  click('Save', sheet() as HTMLElement);
  expect(screen.calls('triggers.save')).toEqual([{
    input: { on: 'cron', cron: '0 9 * * 1', name: 'Weekly architecture check', workflowSlug: 'architecture', objective: "Review this week's changes for architectural drift, dead code and missed reuse, and list what to fix.", cooldownMs: 0 },
    projectId: 'p1',
  }]);
  await screen.answer('triggers.save', { triggerId: CRON_ID });
  expect(sheet()).toBeNull();

  await press(starters[3]);
  expect(field('Name').value).toBe('Living Doc drift');
  click('Save', sheet() as HTMLElement);
  expect(screen.calls('triggers.save')[1]).toEqual({
    input: expect.objectContaining({ on: 'event', eventKind: 'release_shipped', name: 'Living Doc drift', workflowSlug: 'research', cooldownMs: 0 }),
    projectId: 'p1',
  });
});

test('a phone shows the list, drills into one trigger (marking it read only then), and Back returns', async () => {
  phone(true);
  const screen = render();
  expect(document.querySelector('[aria-label="Loading triggers"] .shimmer')).not.toBeNull();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT, CRON], unreadCount: 1 });
  expect(document.querySelector('h1')?.textContent).toBe('Triggers');
  expect(pressables()).toHaveLength(2);
  expect(pressables()[0]?.querySelector('[data-tone="building"][aria-hidden="true"]')).not.toBeNull();
  expect(screen.calls('triggers.markRead')).toEqual([]);

  await press(pressables()[0]);
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${EVENT_ID}`);
  expect(document.querySelector('h1')?.textContent).toBe('Research');
  expect(screen.calls('triggers.markRead')).toHaveLength(1);
  expect(button('Run now')).toBeDefined(); // the sticky footer
  click('Back to Triggers');
  expect(window.location.hash).toBe('#/p/p1/triggers');
  expect(document.querySelector('h1')?.textContent).toBe('Triggers');
  expect(pressables()).toHaveLength(2);
});
