// @vitest-environment jsdom
import { describeSurface } from '../transport/error';
import type { InboxItem } from '@relay-v3/contract';
import { PARITY_HOST, PARITY_LIVE } from '@relay-v3/contract/testing';
import { act, useState, type ComponentProps } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { useInboxActions } from './inbox-actions';
import { LeadActivity } from './LeadRail';
import { InboxPanel } from './InboxPanel';

const SESSION = '00000000-0000-4000-8000-000000000001' as NonNullable<InboxItem['sessionId']>;
const item = (entityId: string, over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'report', entityId, occurrence: '1', title: entityId, subtitle: 'Lead', occurredAt: 1, readAt: null,
  priority: 'normal', badge: 'Report ready', canDismiss: true, canSnooze: true, alertKey: 'highFailedRun', actions: [{ verb: 'open', label: 'Open' }], ...over,
});
const ASK = item('7', { kind: 'question', title: 'Any day?', priority: 'high', badge: 'Question', alertKey: 'highQuestion', canDismiss: false, sessionId: SESSION, ordinal: 1, actions: [{ verb: 'answer', label: 'Answer', cardId: 7 }] });
const NOTE = item('Weekly', { badge: 'Reminder', alertKey: 'highReminder' });
const ROWS = [NOTE, ASK].map((each) => ({ projectId: 'p1', item: each }));

type Lists = Pick<ComponentProps<typeof InboxPanel>, 'rows' | 'snoozed'>;
/** Lists what the server reports next. */
let report: (lists: Lists) => void;
function Panel() {
  const [lists, setLists] = useState<Lists>({ rows: ROWS, snoozed: [] });
  report = setLists;
  return <InboxPanel {...lists} actions={useInboxActions()} />;
}

const all = () => Array.from(document.querySelectorAll('button'));
const press = (label: string) => act(async () => all().find((each) => (each.getAttribute('aria-label') ?? each.textContent) === label)!.click());
const tabs = () => Array.from(document.querySelectorAll('[aria-label="Show"] button'), (each) => each.textContent);
const titles = () => Array.from(document.querySelectorAll('h4'), (each) => each.textContent);
const pressed = () => Array.from(document.querySelectorAll('[aria-label="Inbox type"] [aria-pressed="true"]'), (each) => each.textContent);

afterEach(unmountPages);

test('Inbox rows identify the sender and keep it beside the project and badge while reading', async () => {
  const sources: [Pick<InboxItem, 'kind' | 'paired'>, string][] = [
    [{ kind: 'question' }, 'Lead'], [{ kind: 'chat', paired: true }, 'Worktree'],
    [{ kind: 'slice' }, 'Build'], [{ kind: 'playbook' }, 'Playbook'],
    [{ kind: 'release' }, 'Release'], [{ kind: 'worker_join' }, 'Worker'],
    [{ kind: 'sign_in' }, 'Host'], [{ kind: 'github_review' }, 'GitHub · PR #42'],
  ];
  renderOnWire(<Panel />);
  const rows = sources.map(([source]) => ({
    projectId: 'p1', project: 'Atlas', item: item(source.kind, { ...source, subtitle: '' }),
    ...(source.kind === 'github_review' ? { prNumber: 42 } : {}),
  }));
  await act(async () => report({ rows, snoozed: [] }));
  for (const [source, sender] of sources) {
    const row = document.querySelector(`[aria-label="Open: ${source.kind}"]`)?.closest('[data-item]');
    expect(row?.textContent).toContain(`From ${sender}`);
  }
  await press('Open: github_review');
  const reading = document.querySelector('[aria-label="Reading"]')?.textContent;
  for (const label of ['From GitHub · PR #42', 'Atlas', 'Report ready']) expect(reading).toContain(label);
});

test('the project Inbox keeps its name and icon while reading, paging and viewing snoozed items', async () => {
  const noop = () => undefined;
  const previous = window.location.hash;
  window.location.hash = '#/p/p1/lead?panel=inbox';
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', addEventListener: noop, removeEventListener: noop }));
  try {
    const wire = renderOnWire(<LeadActivity projectId="p1" open onOpenChange={noop} runningAgents={[]} leadChats={[]}
      onOpenSlice={noop} onOpenAgent={noop} onOpenMessage={noop} onOpenPlaybook={noop} />);
    await wire.show('projects', { projects: [{ projectId: 'p1', path: '/repo', engine: 'active', iconUrl: '/atlas.png',
      summary: { title: 'Atlas', active: 0, queued: 0, releaseReady: 0, updatedAt: 0 } }] });
    await wire.show('inbox', PARITY_LIVE);
    await wire.show('globalInbox', { projects: [], host: PARITY_HOST });
    const row = (title: string) => document.querySelector(`[aria-label="Open: ${title}"]`)?.closest('[data-item]');
    const checkProject = (element: Element | null | undefined) => {
      expect(element?.textContent).toContain('Atlas');
      expect(element?.querySelector('img')?.getAttribute('src')).toBe('/atlas.png');
    };
    expect(row('box wants to join as a worker')?.textContent).toContain('From Worker');
    expect(row('box wants to join as a worker')?.textContent).not.toContain('Atlas');
    const title = PARITY_LIVE.items[0]!.title;
    checkProject(row(title));
    await press(`Open: ${title}`);
    checkProject(document.querySelector('[aria-label="Reading"]'));
    await press('Inbox');
    await press('Show older questions');
    await wire.failView('inbox', 'Older page unavailable');
    expect(document.body.textContent).not.toContain('Older page unavailable');
    await press('Technical details');
    expect(document.querySelector('[data-slot="surface-details"] pre')?.textContent).toBe('Older page unavailable');
    await press('Try again');
    await wire.show('inbox', { ...PARITY_LIVE, items: [ASK], more: [], snoozed: [] });
    checkProject(row('Any day?'));
    await press('Open: Any day?');
    expect(row('Any day?')).toBeUndefined();
    await wire.show('inbox', { ...PARITY_LIVE, items: [{ ...ASK, occurrence: '2' }], more: [], snoozed: [] });
    checkProject(row('Any day?'));
    await press('Snoozed3');
    checkProject(row(PARITY_LIVE.snoozed[0]!.item.title));
  } finally {
    unmountPages();
    vi.unstubAllGlobals();
    window.location.hash = previous;
  }
});

test('what waits is one flat list newest first, narrowed by type, under Needs you and Snoozed, with no Done or Clear all', async () => {
  const held = item('Held', { badge: 'Held build', alertKey: 'highHeldBuild', occurredAt: 3 });
  function Listed() {
    return <InboxPanel rows={[...ROWS, { projectId: 'p1', item: held }]} snoozed={[]} uncarried={60} actions={useInboxActions()} />;
  }
  renderOnWire(<Listed />);
  expect(tabs()).toEqual(['Needs you63', 'Snoozed']);
  expect(document.querySelector('section')).toBeNull();
  expect(pressed()).toEqual(['All']);
  expect(titles()).toEqual(['Held', 'Any day?', 'Weekly']);
  expect(document.body.textContent).not.toContain('Clear all');
  await press('Blocked');
  expect([pressed(), titles()]).toEqual([['Blocked'], ['Held']]);
  await press('Releases');
  expect([titles(), document.body.textContent]).toEqual([[], expect.stringContaining('No matching items')]);
  await press('All');
  expect(titles()).toEqual(['Held', 'Any day?', 'Weekly']);
});

test('an approval shows each new outcome and links to the message when reopened', async () => {
  const wire = renderOnWire(<Panel />);
  const approval: InboxItem = { ...ASK, kind: 'approval', alertKey: 'highApproval', ordinal: 32,
    actions: [{ verb: 'approve', label: 'Approve', cardId: 7 }, { verb: 'open', label: 'Review' }] };
  await act(async () => report({ rows: [{ projectId: 'p1', item: approval }], snoozed: [] }));
  await press('Open: Any day?');
  expect(wire.calls('chat.transcript')).toEqual([{ sessionId: SESSION, around: 32 }]);
  const card = { kind: 'question', id: 7, ordinal: 32, turnId: 1, at: 1, streaming: false, title: 'Any day?',
    questionKind: 'approval', options: [{ id: 'y', label: 'Approve' }] };
  const transcript = (state: 'settled' | 'skipped' | 'open', answer: string | null = null) => wire.answer('chat.transcript', {
    items: [{ ...card, state, answer }], turnMeta: [], queued: [], more: true, hasMoreBefore: true, hasMoreAfter: true, oldestOrdinal: 32, newestOrdinal: 32,
  });
  const update = (occurrence: string) => act(async () => report({ rows: [{ projectId: 'p1', item: { ...approval, occurrence } }], snoozed: [] }));
  await transcript('settled', 'Handled elsewhere');
  expect(document.body.textContent).toContain('Settled');
  await update('2');
  expect(document.body.textContent).not.toContain('Handled elsewhere');
  await transcript('skipped');
  expect(document.body.textContent).toContain('Skipped');
  await update('3');
  await transcript('open');
  await press('Approve');
  expect(wire.calls('chat.send')).toMatchObject([{ kind: 'answer', sessionId: SESSION, cardIds: [7], answers: { 'Any day?': 'Approve' } }]);
  await press('Show in chat');
  expect(window.location.hash).toBe(`#/p/p1/lead?chat=${SESSION}&at=32`);
});

test('retry and preview restart confirm only once the server accepts the action', async () => {
  const wire = renderOnWire(<Panel />);
  const rows = [
    item('Build', { kind: 'slice', sliceId: '00000000-0000-4000-8000-000000000002' as NonNullable<InboxItem['sliceId']>, actions: [{ verb: 'retry', label: 'Retry' }] }),
    item('Preview', { kind: 'preview_down', actions: [{ verb: 'restart_preview', label: 'Restart' }] }),
  ].map(item => ({ projectId: 'p1', item }));
  await act(async () => report({ rows, snoozed: [] }));
  await press('Retry');
  await press('Restart');
  expect(wire.socket.toasts.get()).toHaveLength(0);
  await wire.answer('pipeline.retry', { ok: true });
  await wire.answer('preview.control', { ok: true });
  expect(wire.socket.toasts.get()).toMatchObject([
    { tone: 'info', title: 'Retrying "Build"' }, { tone: 'info', title: 'Restarting preview…' },
  ]);
});

test('what is snoozed, dismissed or answered moves at once with live counts, and Undo brings it back', async () => {
  const wire = renderOnWire(<Panel />);
  expect(tabs()).toEqual(['Needs you2', 'Snoozed']);

  await press('Dismiss');
  expect(tabs()).toEqual(['Needs you1', 'Snoozed']);
  await wire.answer('chat.inbox', {});
  await act(async () => wire.socket.toasts.get().at(-1)!.action!.run());
  expect(wire.calls('chat.inbox').at(-1)).toMatchObject({ op: 'unarchive', entityId: 'Weekly' });
  expect(tabs()).toEqual(['Needs you2', 'Snoozed']);

  await act(async () => all().filter((each) => each.getAttribute('aria-label') === 'Snooze until tomorrow 9:00 AM')[1]!.click());
  expect(tabs()).toEqual(['Needs you1', 'Snoozed1']);

  await press('Open: Any day?');
  expect(all().some(button => button.textContent === 'Answer')).toBe(false);
  const card = { kind: 'question', id: 7, ordinal: 1, turnId: 1, at: 1, streaming: false, title: 'Any day?', detail: [{ kind: 'note', text: 'Weekends included.' }], questionKind: 'approval', state: 'open', options: [{ id: 'y', label: 'Yes' }], answer: null };
  await wire.answer('chat.transcript', { items: [card], turnMeta: [], queued: [], more: false, hasMoreBefore: false, hasMoreAfter: false, oldestOrdinal: 1, newestOrdinal: 1 });
  expect(document.body.textContent).toContain('Weekends included.');
  await press('Yes');
  expect(wire.socket.toasts.get().some(toast => toast.title === 'Sent to Lead')).toBe(false);
  await wire.answer('chat.send', { ok: true });
  const confirmation = wire.socket.toasts.get().at(-1)!;
  expect(confirmation).toMatchObject({ title: 'Sent to Lead', body: 'Yes', action: { label: 'Open chat' } });
  await act(async () => confirmation.action!.run());
  expect(window.location.hash).toBe(`#/p/p1/lead?chat=${SESSION}&at=1`);
  expect(tabs()).toEqual(['Needs you', 'Snoozed1']);
  expect(document.body.textContent).toContain('All caught up');
});

test('a snoozed item is back under Needs you once the server lists the same occurrence again', async () => {
  renderOnWire(<Panel />);
  await act(async () => all().filter((each) => each.getAttribute('aria-label') === 'Snooze until tomorrow 9:00 AM')[1]!.click());
  await act(async () => report({ rows: [...ROWS], snoozed: [] })); // an unrelated change, reported before the snooze
  expect(tabs()).toEqual(['Needs you1', 'Snoozed1']);
  await act(async () => report({ rows: [ROWS[1]!], snoozed: [{ ...ROWS[0]!, until: 2 }] }));
  expect(tabs()).toEqual(['Needs you1', 'Snoozed1']);
  await act(async () => report({ rows: ROWS, snoozed: [] }));
  expect(tabs()).toEqual(['Needs you2', 'Snoozed']);
  expect(titles()).toEqual(['Any day?', 'Weekly']);
});

test('a failed Inbox refresh keeps the last rows and folds the reason while offering another read', async () => {
  const retry = vi.fn();
  function RefreshFailed() {
    return <InboxPanel actions={useInboxActions()} rows={ROWS} snoozed={[]} error={describeSurface('ECONNRESET')} onRetry={retry} />;
  }
  renderOnWire(<RefreshFailed />);
  expect(titles()).toEqual(['Any day?', 'Weekly']);
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('The Inbox may be out of date');
  expect(alert?.textContent).not.toContain('ECONNRESET');
  await press('Technical details');
  expect(alert?.querySelector('pre')?.textContent).toBe('ECONNRESET');
  await press('Try again');
  expect(retry).toHaveBeenCalledOnce();
});
