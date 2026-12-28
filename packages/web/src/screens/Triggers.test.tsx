// @vitest-environment jsdom
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { DEFAULT_WORKFLOW_TEMPLATES } from '@relay-v3/contract';
import { MasterDetail, Rail, RailItem } from '../components/relay/Templates';
import { act, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { Triggers } from './Triggers';

Element.prototype.scrollIntoView = () => undefined;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly projectId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };

/** `Triggers` for project `p1` on a fake wire: `calls` reads a call's inputs, `answer` settles its latest call, `show` pushes a view, `end` ends one. */
function render() {
  const { sent, events, socket } = openWire<Sent>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Triggers projectId="p1" /></TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  let rev = 0;
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  const subOf = (name: string) => sent.findLast((message) => message.type === 'view.sub' && message.view?.name === name)?.subId;
  return {
    subs: (name: string) => sent.filter((message) => message.type === 'view.sub' && message.view?.name === name).length,
    calls: (name: string) => named(name).map((message) => ({ input: message.call?.input, projectId: message.projectId })),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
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
/** No audit schedule and no reminders. */
const NONE = { architectureSchedule: null, reminders: [] };
const workflow = (slug: keyof typeof DEFAULT_WORKFLOW_TEMPLATES) => ({ workflow: { id: `w-${slug}`, ...DEFAULT_WORKFLOW_TEMPLATES[slug] }, scope: 'global', overridden: false });
const WORKFLOWS = { workflows: [workflow('feature'), workflow('research'), workflow('architecture')] };
const step = (more: object) => ({ name: 'research', type: 'agent', status: 'running', sessionId: SESSION, artifacts: [], summary: null, startedAt: NOW - 60_000, endedAt: null, ...more });
const run = (runId: string, more: object) => ({
  runId, state: 'completed', createdAt: NOW - 60_000, endedAt: null, durationMs: null, costUsd: 0.25, costSource: 'reported', unread: false, steps: [],
  error: null, reportPath: null, reportMarkdown: null, reportTruncated: false, ...more,
});
const RUNNING = run(RUN, {
  state: 'running', unread: true, reportPath: 'reports/triage.md', reportMarkdown: '# Findings\n\nThe **culprit** is a91c3e2.',
  steps: [
    step({ artifacts: [{ type: 'design', title: 'Fix sketch', path: 'designs/fix.html' }] }),
    step({ name: 'report', type: 'agent', status: 'pending', sessionId: null, startedAt: null, endedAt: null }),
  ],
});
const FAILED = run(OLD_RUN, { state: 'failed', createdAt: NOW - 86_400_000, endedAt: NOW - 86_000_000, durationMs: 400_000, costSource: 'estimated', error: 'Runner hit its usage window' });
const COMPLETED = run(OLD_RUN, { state: 'completed', createdAt: NOW - 86_400_000, endedAt: NOW - 86_000_000, durationMs: 400_000, reportMarkdown: 'All clear this week.' });

const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
const press = (row: Element | undefined) => act(() => (row as HTMLElement | undefined)?.click());
const keyDown = (key: string) => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]'));
const flatRows = (title: string) => {
  const group = document.querySelector(`section[aria-label="${title}"]`);
  return Array.from(group?.querySelectorAll<HTMLElement>('[role="list"] [role="listitem"] [role="button"], [role="list"] [role="listitem"] > div > button:not([role="switch"])') ?? []);
};
const heading = () => document.querySelector('h2')?.textContent;
const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
const field = (label: string) => Array.from(document.querySelectorAll('label')).find((each) => each.querySelector('span')?.textContent === label)?.querySelector('input, textarea') as HTMLInputElement;
const openMenu = (label: string) => act(() => void button(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const menuItem = (text: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((each) => each.textContent?.startsWith(text));
const output = () => document.querySelector<HTMLElement>('article[aria-label="Run output"]') as HTMLElement;
const phone = (matches: boolean) => {
  window.matchMedia = ((query: string) => ({ matches, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.location.hash = '#/p/p1/triggers';
  phone(false);
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/markdown', 'content-length': '120' }) })));
});
afterEach(() => {
  unmountPages();
  vi.useRealTimers();
  window.location.hash = '';
  vi.unstubAllGlobals();
  delete (window as Partial<Window>).matchMedia;
});

test('an unselected phone master list has one tab stop, pushes on activation and restores the selected option on back', async () => {
  phone(true);
  function Browser() {
    const [chosen, choose] = useState<string | null>(null);
    const rail = <Rail label="Triggers">{['Event', 'Cron'].map((name) => (
      <RailItem key={name} selected={chosen === name} onClick={() => choose(name)}>{name}</RailItem>
    ))}</Rail>;
    const header = <div role="tablist"><button type="button" role="tab" aria-selected="true">All</button></div>;
    return <MasterDetail rail={rail} railHeader={header} listBar={<output>{chosen}</output>}>{chosen}</MasterDetail>;
  }
  const root = pageRoot();
  act(() => root.render(<Browser />));
  const [first, second] = rows() as [HTMLElement, HTMLElement];
  expect(document.querySelector('aside [role="tab"]')).toBeTruthy();
  expect([first.tabIndex, second.tabIndex]).toEqual([0, -1]);
  first.focus();
  act(() => keyDown('ArrowDown'));
  expect(document.activeElement).toBe(second);
  expect(document.querySelector('section')).toBeNull();
  await act(async () => keyDown('Enter'));
  expect(second.closest('[hidden]')).toBeTruthy();
  expect(document.querySelector('section output')?.textContent).toBe('Cron');
  await press(button('Back to List'));
  expect(document.querySelector('section')).toBeNull();
  expect(document.activeElement).toBe(second);
  expect(second.ariaSelected).toBe('true');
  expect([first.tabIndex, second.tabIndex]).toEqual([-1, 0]);
});

test('desktop lists triggers beside the selected DetailHeader, disables Run now while live, opens Edit and ConfirmModal Delete, with zero hardcoded colours', async () => {
  const screen = render();
  expect(document.querySelector('[aria-label="Loading triggers"]')).not.toBeNull();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT, CRON], unreadCount: 1, ...NONE });
  const [, event, cron] = rows() as [HTMLElement, HTMLElement, HTMLElement];
  expect([event, cron].map((row) => row.querySelector('[aria-label="Unread"]') !== null)).toEqual([true, false]);
  expect(event.textContent).toContain('The baseline check fails');
  expect(event.getAttribute('aria-selected')).toBe('true');
  expect(heading()).toBe('Research');
  await screen.answer('triggers.runs', { runs: [RUNNING] });
  expect(button('Run now').disabled).toBe(true);
  click('Enable Weekly review', cron);
  expect(screen.calls('triggers.toggle')).toEqual([{ input: { triggerId: CRON_ID, enabled: false }, projectId: 'p1' }]);
  event.focus();
  act(() => keyDown('ArrowDown'));
  expect(document.activeElement).toBe(cron);
  act(() => keyDown('ArrowUp'));
  expect(document.activeElement).toBe(event);
  act(() => keyDown('ArrowDown'));
  expect(heading()).toBe('Research');
  await act(async () => keyDown(' '));
  expect(document.activeElement).toBe(cron);
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${CRON_ID}`);
  expect(heading()).toBe('Weekly review');
  await screen.fail('triggers.markRead', 'Previous trigger could not be marked read');
  expect(document.body.textContent).not.toContain('Previous trigger could not be marked read');
  expect(document.body.textContent).toContain('2026-12-14 09:00 UTC');
  expect(button('Run now').disabled).toBe(false);
  click('Run now');
  expect(screen.calls('triggers.test')).toEqual([{ input: { triggerId: CRON_ID }, projectId: 'p1' }]);
  await screen.answer('triggers.test', { runId: NEXT_RUN });
  expect(screen.calls('triggers.runs').at(-1)).toEqual({ input: { triggerId: CRON_ID, limit: 10 }, projectId: 'p1' });
  click('Edit');
  expect(field('Name').value).toBe('Weekly review');
  click('Cancel', sheet() as HTMLElement);
  openMenu('Trigger actions');
  await act(async () => menuItem('Delete')?.click());
  const modal = document.querySelector<HTMLElement>('[role="alertdialog"]');
  expect(modal).not.toBeNull();
  click('Delete', modal as HTMLElement);
  expect(screen.calls('triggers.remove')).toEqual([{ input: { triggerId: CRON_ID }, projectId: 'p1' }]);
  await screen.show('triggers', { triggers: [EVENT], unreadCount: 1, ...NONE });
  expect(heading()).toBe('Research');
  expect(document.body.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|\b(?:bg|text|border)-(?:red|green|blue|yellow|orange|gray|slate|zinc|white|black)\b/);
});

test('desktop drills a run inline via MasterDetail while keeping the rail docked, renders RecordRow files and StepRow transcripts, and returns via Back', async () => {
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT, CRON], unreadCount: 1, ...NONE });
  expect(screen.calls('triggers.markRead')).toEqual([{ input: { triggerId: EVENT_ID }, projectId: 'p1' }]);
  expect(screen.calls('triggers.runs')).toEqual([{ input: { triggerId: EVENT_ID, limit: 10 }, projectId: 'p1' }]);
  expect(document.querySelector('[aria-label="Reading its runs"]')).not.toBeNull();
  await screen.answer('triggers.runs', { runs: [RUNNING, FAILED] });
  // Level 2 shows Run history FlatList with zero stacked Run output below
  expect(document.querySelector('article[aria-label="Run output"]')).toBeNull();
  expect(flatRows('Run history')).toHaveLength(2);
  expect(flatRows('Run history').map((row) => row.querySelector('[aria-label="Unread"]') !== null)).toEqual([true, false]);
  expect(fetch).not.toHaveBeenCalled();
  // Drill into Level 3
  await press(flatRows('Run history')[0]);
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${EVENT_ID}&run=${RUN}`);
  expect(rows()).toHaveLength(3);
  expect(button('Back to Research')).toBeDefined();
  expect(output().querySelectorAll('ol[aria-label="Steps"] li').length).toBeGreaterThanOrEqual(2);
  expect(output().textContent).toContain('The culprit is a91c3e2.');
  expect(output().querySelectorAll('[role="list"][aria-label="Saved artifacts"] [role="listitem"] button')).toHaveLength(2);
  click('Stop');
  expect(screen.calls('pipeline.stop')).toEqual([{ input: { target: 'run', runId: RUN }, projectId: 'p1' }]);
  click('Open research transcript', output());
  expect(Array.from(document.querySelectorAll('[role="dialog"]')).some((dialog) => dialog.textContent?.includes('Research · research'))).toBe(true);
  // Pop back to Level 2
  click('Back to Research');
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${EVENT_ID}`);
  expect(document.querySelector('article[aria-label="Run output"]')).toBeNull();
  // Drill into failed run and check Callout error
  await press(flatRows('Run history')[1]);
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${EVENT_ID}&run=${OLD_RUN}`);
  expect(output().querySelector('[role="alert"]')?.textContent).toBe('Runner hit its usage window');
  // Unchanged trigger view does not re-read markRead or runs
  await screen.show('triggers', { triggers: [{ ...EVENT }], unreadCount: 1, ...NONE });
  expect(screen.calls('triggers.markRead')).toHaveLength(1);
  expect(screen.calls('triggers.runs')).toHaveLength(1);
});

test('desktop run links keep Back available while loading, on read failure and after retry outside recent history', async () => {
  window.location.hash = `#/p/p1/triggers?trigger=${EVENT_ID}&run=missing-run`;
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT], unreadCount: 0, ...NONE });
  expect(button('Back to Research').disabled).toBe(false);
  await screen.fail('triggers.runs', 'Read failed');
  expect(button('Back to Research').disabled).toBe(false);
  click('Retry');
  expect(screen.calls('triggers.runs')).toHaveLength(2);
  await screen.answer('triggers.runs', { runs: [COMPLETED] });
  expect(document.querySelector('[data-empty-state]')).not.toBeNull();
  click('Back to Research');
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${EVENT_ID}`);
  expect(flatRows('Run history')).toHaveLength(1);
});

test('a run parked at its gate approves or redoes via GateControl inside Callout and locks while pending', async () => {
  window.location.hash = `#/p/p1/triggers?trigger=${EVENT_ID}&run=${RUN}`;
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [{ ...EVENT, lastRunStatus: 'awaiting_gate' }], unreadCount: 0, ...NONE });
  const parked = run(RUN, { state: 'awaiting_gate', steps: [step({ name: 'research', status: 'succeeded' }), step({ name: 'approve', type: 'gate', status: 'waiting', sessionId: null })] });
  await screen.answer('triggers.runs', { runs: [parked] });
  const note = output().querySelector('textarea') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, 'Go ahead');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click('Approve & continue', output());
  expect(screen.calls('pipeline.resolve')).toEqual([{ input: { of: 'playbookGate', runId: RUN, approve: true, note: 'Go ahead' }, projectId: 'p1' }]);
  expect(button('Stop', output()).disabled).toBe(true);
});

test('Redo at a parked gate sends the step before it back with the note, through pipeline.resolve', async () => {
  window.location.hash = `#/p/p1/triggers?trigger=${EVENT_ID}&run=${RUN}`;
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [{ ...EVENT, lastRunStatus: 'awaiting_gate' }], unreadCount: 0, ...NONE });
  await screen.answer('triggers.runs', { runs: [run(RUN, { state: 'awaiting_gate', steps: [step({ name: 'research', status: 'succeeded' }), step({ name: 'approve', type: 'gate', status: 'waiting', sessionId: null })] })] });
  const note = output().querySelector('textarea') as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(note, 'Dig deeper');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click('Redo research', output());
  expect(screen.calls('pipeline.resolve')).toEqual([{ input: { of: 'playbookGate', runId: RUN, approve: false, note: 'Dig deeper', revise: true }, projectId: 'p1' }]);
});

test('an open drilled run is read again after Stop or an answered gate, and when workRail shows its steps move', async () => {
  window.location.hash = `#/p/p1/triggers?trigger=${EVENT_ID}&run=${RUN}`;
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT], unreadCount: 0, ...NONE });
  await screen.answer('triggers.runs', { runs: [RUNNING] });
  const railOf = (status: string) => ({
    active: [], queued: [], gates: [],
    playbooks: [{ runId: RUN, workflowSlug: 'research', title: 'Research', objective: 'o', state: 'running', error: null, createdAt: 1, updatedAt: 2, steps: [{ name: 'research', type: 'agent', output: 'report', status, sessionId: null, artifacts: [], startedAt: 1, endedAt: null }] }],
  });
  await screen.show('workRail', railOf('running'));
  expect(screen.calls('triggers.runs')).toHaveLength(1);
  await screen.show('workRail', railOf('running'));
  expect(screen.calls('triggers.runs')).toHaveLength(1);
  await screen.show('workRail', railOf('waiting'));
  expect(screen.calls('triggers.runs')).toHaveLength(2);
  click('Stop');
  await screen.answer('pipeline.stop', { ok: true });
  expect(screen.calls('triggers.runs')).toHaveLength(3);
  await screen.answer('triggers.runs', { runs: [run(RUN, { state: 'awaiting_gate', steps: [step({ name: 'research', status: 'succeeded' }), step({ name: 'approve', type: 'gate', status: 'waiting', sessionId: null })] })] });
  click('Approve & continue', output());
  await screen.answer('pipeline.resolve', { ok: true });
  expect(screen.calls('triggers.runs')).toHaveLength(4);
});

test('a failed read renders EmptyState tone=error with Retry, and an empty project offers starters that open the sheet prefilled', async () => {
  const screen = render();
  await screen.end('triggers');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not read triggers');
  click('Retry');
  expect(screen.subs('triggers')).toBe(2);
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [], unreadCount: 0, ...NONE });
  const starters = flatRows('Start from an example');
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

test('mobile renders FlatList -> Trigger DrillPage -> Run DrillPage -> Back -> Back with non-propagating switches and focus restore', async () => {
  phone(true);
  const screen = render();
  expect(document.querySelector('[aria-label="Loading triggers"]')).not.toBeNull();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [EVENT, CRON], unreadCount: 1, ...NONE });
  expect(button('New trigger')).toBeDefined();
  expect(flatRows('Triggers')).toHaveLength(2);
  expect(screen.calls('triggers.markRead')).toEqual([]);
  click('Enable Weekly review');
  expect(screen.calls('triggers.toggle')).toEqual([{ input: { triggerId: CRON_ID, enabled: false }, projectId: 'p1' }]);
  expect(screen.calls('triggers.runs')).toEqual([]);
  // Push Level 2 (Trigger DrillPage)
  await press(flatRows('Triggers')[0]);
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${EVENT_ID}`);
  expect(screen.calls('triggers.markRead')).toHaveLength(1);
  expect(document.querySelector('h1')?.textContent).toBe('Research');
  expect(button('Run now').disabled).toBe(true);
  await screen.answer('triggers.runs', { runs: [RUNNING, FAILED] });
  expect(flatRows('Run history')).toHaveLength(2);
  // Push Level 3 (Run DrillPage)
  await press(flatRows('Run history')[0]);
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${EVENT_ID}&run=${RUN}`);
  expect(button('Back to Research')).toBeDefined();
  expect(button('Stop')).toBeDefined();
  // Pop Level 3 -> Level 2 (unwinds history via popstate)
  const popToTrigger = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
  click('Back to Research');
  expect(flatRows('Run history')).toHaveLength(2);
  await act(() => popToTrigger);
  expect(window.location.hash).toBe(`#/p/p1/triggers?trigger=${EVENT_ID}`);
  // Pop Level 2 -> Level 1 (unwinds history via popstate)
  const popToList = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
  click('Back to Triggers');
  await act(() => popToList);
  expect(window.location.hash).toBe('#/p/p1/triggers');
  expect(document.activeElement).toBe(flatRows('Triggers')[0]);
  expect(document.querySelector('[data-slot="detail-header"]')).toBeNull();
});

const AUDIT = { autoRefresh: true, lastAutoRefreshAt: null, schedule: { mode: 'event', event: 'after_merge' }, nextRunAt: null, lastReviewedAt: NOW - 3_600_000, lastDepth: 'deep', active: true };
/** What a scan answers: a map with nothing on it. */
const SCANNED = {
  enabled: true, autoRefresh: true, lastAutoRefreshAt: null, schedule: { mode: 'event', event: 'after_merge' }, nextRunAt: null, hasSnapshot: true, commitSha: 'abc1234', reviewCommitId: null, historyUnavailable: false,
  hasBuildHistory: false, truncated: false, windowDays: 30, scannedAt: NOW, fileCount: 0, healthPct: 100, watchPct: 0, troublePct: 0, troubleCount: 0,
  watchCount: 0, cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [], changedFiles: 0, changedFilesSinceReview: 0, changedPathsSinceReview: [],
  systemSummary: null, review: null, parts: [], links: [], tiers: [], roles: [], flows: [], patterns: [], coChangeGroups: [], findings: [], history: [],
  patternSummary: { goodCount: 0, rethinkCount: 0, mixedCount: 0, totalCount: 0 },
  checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: null },
};
const PLAN = {
  state: 'confirm', planId: 'a'.repeat(64), reason: null, commitSha: 'abc1234', sourceBytes: 1000, files: 900, chunks: 12, savedChunks: 0, readerStarts: 12, architectStarts: 1,
  maxParallel: 4, maxChunks: 32, automaticMaxChunks: 8, architect: null, reader: null,
};
const REMINDER = { reminderId: 'rem-1', sessionId: SESSION, sessionTitle: 'Ship notes', note: 'Report back', cron: null, dueAt: NOW + 3_600_000, enabled: true, fireCount: 0, lastFiredAt: null };

test('the audit schedule switches modes, days, times and events, runs Deep and links to Architecture; a pending reminder opens its chat or is cancelled', async () => {
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [], unreadCount: 0, architectureSchedule: AUDIT, reminders: [{ ...REMINDER, note: '## **Check**\n#42 merged?' }] });
  expect(heading()).toBe('Architecture Deep Audit');
  expect(document.body.textContent).toContain('After merges');
  expect(document.body.textContent).not.toContain('code groups');
  const pick = (aria: string, label: string) => {
    const enter = (element: Element) => act(() => { element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    enter(document.querySelector(`[aria-label="${aria}"]`) as Element);
    enter(Array.from(document.querySelectorAll('[role="option"]')).find((each) => each.textContent === label) as Element);
  };
  const reminders = [{ ...REMINDER, note: '## **Check**\n#42 merged?' }];
  // Each save answers, then the engine pushes the schedule it stored, as the live view does.
  const save = async (schedule: object, nextRunAt: number | null = null) => {
    await screen.answer('architecture.act', SCANNED);
    await screen.show('triggers', { triggers: [], unreadCount: 0, architectureSchedule: { ...AUDIT, schedule, nextRunAt }, reminders });
  };
  const time = () => document.querySelector<HTMLInputElement>('input[aria-label="Audit time (UTC)"]')!;
  const typeTime = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(time(), value);
    time().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const leave = () => act(() => { time().dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  const weekly = { mode: 'weekly', dayOfWeek: 0, hour: 3, minute: 0 };
  pick('Deep audit schedule', 'Weekly');
  await save(weekly, Date.UTC(2026, 11, 13, 3));
  expect(document.body.textContent).toContain('Weekly on Sunday at 03:00 UTC · next 2026-12-13 03:00 UTC');
  pick('Audit day', 'Wednesday');
  await save({ ...weekly, dayOfWeek: 3 });
  // Typing a time saves nothing until the field is left, and leaving it unchanged saves nothing either.
  typeTime('04:15');
  expect(screen.calls('architecture.act')).toHaveLength(2);
  leave();
  await save({ ...weekly, dayOfWeek: 3, hour: 4, minute: 15 });
  expect(time().disabled).toBe(false);
  leave();
  // A refused time goes back to the saved one.
  typeTime('05:00');
  leave();
  await screen.fail('architecture.act', 'Engine is busy');
  expect(time().value).toBe('04:15');
  expect(document.body.textContent).toContain('Not changed');
  pick('Deep audit schedule', 'Daily');
  await save({ mode: 'daily', hour: 2, minute: 0 });
  expect(document.body.textContent).toContain('Daily at 02:00 UTC');
  pick('Deep audit schedule', 'After an event');
  await save({ mode: 'event', event: 'after_merge' });
  pick('Audit event', 'After a release ships');
  await save({ mode: 'event', event: 'release_shipped' });
  expect(document.body.textContent).toContain('After each release');
  pick('Audit event', 'After a milestone finishes');
  await save({ mode: 'event', event: 'milestone_completed' });
  expect(document.body.textContent).toContain('After each milestone');
  pick('Deep audit schedule', 'Manual only');
  await save({ mode: 'manual' });
  expect(document.body.textContent).toContain('Manual only');
  await screen.answer('architecture.get', { ...SCANNED, deepPlan: { ...PLAN, planId: null, reason: 'This one needs 12 groups.' } });
  expect(document.body.textContent).toContain('needs 12 groups');
  click('Run Deep now');
  expect(screen.calls('architecture.act').map((call) => call.input)).toEqual([
    { op: 'setSchedule', schedule: weekly },
    { op: 'setSchedule', schedule: { ...weekly, dayOfWeek: 3 } },
    { op: 'setSchedule', schedule: { ...weekly, dayOfWeek: 3, hour: 4, minute: 15 } },
    { op: 'setSchedule', schedule: { ...weekly, dayOfWeek: 3, hour: 5, minute: 0 } },
    { op: 'setSchedule', schedule: { mode: 'daily', hour: 2, minute: 0 } },
    { op: 'setSchedule', schedule: { mode: 'event', event: 'after_merge' } },
    { op: 'setSchedule', schedule: { mode: 'event', event: 'release_shipped' } },
    { op: 'setSchedule', schedule: { mode: 'event', event: 'milestone_completed' } },
    { op: 'setSchedule', schedule: { mode: 'manual' } },
    { op: 'planDeep' },
  ]);
  await screen.answer('architecture.act', { ...SCANNED, deepPlan: PLAN });
  expect(screen.calls('architecture.act')).toHaveLength(10);
  click('Start Deep audit', sheet() as HTMLElement);
  expect(screen.calls('architecture.act').at(-1)?.input).toEqual({ op: 'analyze', depth: 'deep', planId: PLAN.planId });
  await press(rows()[1]);
  expect(document.body.textContent).toContain('Check\n#42 merged?');
  expect(document.body.textContent).toContain('Once · next 2026-12-10 02:00 UTC');
  click('Cancel');
  expect(screen.calls('triggers.cancelReminder')).toEqual([{ input: { reminderId: 'rem-1' }, projectId: 'p1' }]);
  click('Open chat');
  expect(window.location.hash).toBe(`#/p/p1/lead?chat=${SESSION}`);
});

test('mobile pushes the reminders as their own page, without the audit while Architecture is off', async () => {
  phone(true);
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  await screen.show('triggers', { triggers: [], unreadCount: 0, architectureSchedule: null, reminders: [{ ...REMINDER, enabled: false, dueAt: null, lastFiredAt: NOW }] });
  expect(flatRows('Schedules')).toHaveLength(1);
  await press(flatRows('Schedules')[0]);
  expect(document.body.textContent).toContain('Sent 2026-12-10 01:00 UTC');
  expect(() => button('Cancel')).toThrow();
  expect(document.querySelector('section[aria-label="Upcoming"]')).toBeNull();
  expect(button('Back to Triggers')).toBeDefined();
});

test('reminders are grouped into upcoming and recently sent; a sent one is dismissed, or all are cleared', async () => {
  const screen = render();
  await screen.show('projectWorkflows', WORKFLOWS);
  const sent = { ...REMINDER, reminderId: 'rem-2', note: 'Already told', enabled: false, dueAt: null, lastFiredAt: NOW };
  await screen.show('triggers', { triggers: [], unreadCount: 0, architectureSchedule: null, reminders: [REMINDER, sent] });
  const group = (label: string) => document.querySelector(`section[aria-label="${label}"]`) as HTMLElement;
  expect(group('Upcoming').textContent).toContain('Report back');
  expect(group('Upcoming').textContent).not.toContain('Already told');
  expect(group('Recently sent').textContent).toContain('Already told');
  expect(() => button('Dismiss', group('Upcoming'))).toThrow();
  click('Dismiss', group('Recently sent'));
  expect(screen.calls('triggers.cancelReminder')).toEqual([{ input: { reminderId: 'rem-2' }, projectId: 'p1' }]);
  click('Clear sent');
  expect(screen.calls('triggers.clearSentReminders')).toEqual([{ input: {}, projectId: 'p1' }]);
});
