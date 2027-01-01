// @vitest-environment jsdom
import type { InboxItem } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { useInboxActions } from './inbox-actions';
import { pendingLeadDraft, setPendingLeadDraft } from './lead-draft-handoff';
import { useView } from '../transport/react';
import { GlobalInboxTile } from './home/GlobalInboxTile';
import { InboxRow, type InboxRowData } from './InboxRow';

const SLICE = '11111111-1111-4111-8111-111111111111';
const item = (over: Partial<InboxItem>): InboxItem => ({
  kind: 'slice', entityId: 'a', occurrence: '1', title: 'Build one', subtitle: 'On hold', occurredAt: 1, readAt: null,
  priority: 'high', badge: 'Held build', canDismiss: false, canSnooze: true, alertKey: 'highHeldBuild', actions: [{ verb: 'open', label: 'Open build' }], ...over,
});
const url = 'https://github.com/team/app/pull/7';
const run = 'https://github.com/team/app/actions/runs/73';
const ROWS: readonly InboxRowData[] = [
  { projectId: 'p1', item: item({ occurredAt: 4, sliceId: SLICE as NonNullable<InboxItem['sliceId']>, actions: [{ verb: 'retry', label: 'Try again' }, { verb: 'open', label: 'Open build' }] }) },
  { projectId: 'p1', item: item({ occurredAt: 3, kind: 'playbook', entityId: 'c', title: 'Audit', badge: 'Failed run', canDismiss: true, alertKey: 'highFailedRun', actions: [{ verb: 'retry', label: 'Run again' }] }) },
  { projectId: 'p1', host: true, url, prNumber: 7,
    evidence: { kind: 'github_ci', failedChecks: [{ name: 'lint', url: run, annotations: [{ path: 'main.ts', line: 8, level: 'failure', message: 'Missing type' }] }] },
    item: item({ kind: 'github_ci', entityId: 'p1#7', occurrence: 'h1|lint#1', title: 'Checks failed on pull request #7', badge: 'GitHub checks failed', canDismiss: true, canSnooze: false, alertKey: 'highGithubCi', actions: [{ verb: 'open', label: 'Fix' }] }) },
  { projectId: null, project: 'Host', item: item({ kind: 'sign_in', entityId: 'claude', title: 'Expired', badge: 'Sign-in expired', alertKey: 'highSignIn', actions: [{ verb: 'sign_in', label: 'Sign in' }] }) },
];

function List() {
  const actions = useInboxActions();
  return <>{ROWS.map((row) => <InboxRow key={row.item.entityId} row={row} actions={actions} />)}</>;
}

const card = (title: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="listitem"]')).find((each) => each.querySelector('h4')?.textContent === title);
const buttons = (title: string) => Array.from(card(title)!.querySelectorAll('button'), (each) => each.getAttribute('aria-label') ?? each.textContent);
const press = (title: string, label: string) => act(async () => {
  Array.from(card(title)!.querySelectorAll('button')).find((each) => (each.getAttribute('aria-label') ?? each.textContent) === label)!.click();
});
const SNOOZE = 'Snooze until tomorrow 9:00 AM';

afterEach(() => {
  unmountPages();
  window.location.hash = '';
});

test.each([
  { verb: 'ask_lead', label: 'Ask Lead' },
  { verb: 'open_settings', label: 'Open Subscriptions', section: 'subscriptions' },
  { verb: 'open_settings', label: 'Edit workflow', section: 'workflows' },
] as const)('held build opens $label', async (button) => {
  window.location.hash = '#/p/p1/work';
  const row = { projectId: 'p2', item: item({ sliceId: SLICE as NonNullable<InboxItem['sliceId']>, actions: [button] }) };
  function HeldRow() {
    return <InboxRow row={row} actions={useInboxActions()} />;
  }
  renderOnWire(<HeldRow />);
  await press(row.item.title, button.label);
  if (button.verb === 'open_settings') {
    expect(window.location.hash).toBe(`#/p/p1/work?settings=${button.section}`);
  } else {
    expect(window.location.hash).toBe('#/p/p2/lead');
    const draft = pendingLeadDraft('p2');
    setPendingLeadDraft('p2', null);
    expect(draft).not.toContain(SLICE);
    for (const context of [row.item.title, row.item.subtitle]) expect(draft).toContain(context);
  }
});

function HomeInbox() {
  const projects = useView({ name: 'projects' });
  return projects.status === 'ready' ? <GlobalInboxTile projects={projects.value.projects} /> : null;
}

const hosted = ({ projectId, item, url, prNumber, evidence }: InboxRowData) => ({ projectId, item, url, prNumber, evidence });

async function home() {
  const wire = renderOnWire(<HomeInbox />);
  await wire.show('projects', { projects: [{ projectId: 'p1', path: '/app', engine: 'active', summary: { title: 'App', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }] });
  return wire;
}

test('email-style-inbox opens the newest items across types, keeps filters on back and reads the saved GitHub evidence', async () => {
  const review = { ...ROWS[2]!, item: item({ kind: 'github_review', entityId: 'p1#7', title: 'Review', occurredAt: 5,
    priority: 'normal', canSnooze: false, canDismiss: true, alertKey: 'highGithubReview' }),
    evidence: { kind: 'github_review', focusId: 'a', groups: [
      { kind: 'thread', path: 'view.ts', startLine: 4, line: 6, outdated: true },
      { kind: 'thread', partial: true },
    ], items: [
      { id: 'b', g: 0, at: '2026-06-12T02:00:00Z', body: 'Follow-up', author: { login: 'sam' } },
      { id: 'c', g: 1, at: '2026-06-12T01:00:00Z', body: 'Earlier', author: { login: 'sam' } },
      { id: 'd', g: 1, at: '2026-06-12T02:00:00Z', body: 'Later', author: { login: 'sam' } },
      { id: 'a', g: 0, at: '2026-06-12T01:00:00Z', editedAt: '2026-06-12T03:00:00Z', body: 'Original', author: { login: 'sam' } },
    ] },
  } satisfies InboxRowData;
  const wire = await home();
  await wire.show('globalInbox', {
    projects: [{ projectId: 'p1', syncedAt: 1, stale: false, counts: { high: 3 }, items: ROWS.slice(0, 2).map(row => row.item) }],
    host: { items: [hosted(ROWS[2]!), hosted(review), { item: ROWS[3]!.item }], snoozed: [] },
  });
  const titles = () => Array.from(document.querySelectorAll('h4'), heading => heading.textContent);
  const filter = (label: string) => act(() => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Inbox type"] button')).find(button => button.textContent === label)!.click());
  const scope = (label: string) => act(() => Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-label="Project"] button')).find(button => button.textContent === label)!.click());
  scope('Host');
  expect(titles()).toEqual(['Expired']);
  scope('All');
  expect(titles()).toEqual(['Review', 'Build one', 'Audit', ROWS[2]!.item.title, 'Expired']);
  expect(buttons('Build one')).not.toContain('Dismiss');
  expect(document.querySelectorAll('[aria-label="Unread"]')).toHaveLength(5);
  filter('Blocked');
  expect(titles()).toEqual(['Build one', 'Audit']);
  filter('PRs');
  const checks = ROWS[2]!.item.title;
  expect(titles()).toEqual(['Review', checks]);
  await press('Review', 'Open: Review');
  expect(titles()).toEqual(['Review']);
  const threads = card('Review')!.querySelectorAll('article');
  expect(threads[0]!.textContent).toMatch(/view.ts:4–6.*Outdated.*Edited.*Original.*Reply.*Follow-up/);
  expect(threads[1]!.textContent).not.toContain('Reply');
  expect(card('Review')!.querySelector('a')!.href).toBe(url);
  await press('Review', 'Inbox');
  expect(titles()).toEqual(['Review', checks]);
  await press(checks, 'Open: ' + checks);
  expect(card(checks)!.textContent).toMatch(/main.ts:8.*Missing type/);
  expect(Array.from(card(checks)!.querySelectorAll('a'), link => link.href)).toEqual([url, run]);
  await press(checks, 'Dismiss');
  expect(titles()).toEqual(['Review']);
});

test('a snoozed row says when it is back, opens on press and can be brought back now', () => {
  const held = item({ title: 'Later', sliceId: SLICE as NonNullable<InboxItem['sliceId']> });
  function Snoozed() {
    return <InboxRow row={{ projectId: 'p1', item: held }} actions={useInboxActions()} state={{ view: 'snoozed', until: 1 }} />;
  }
  const wire = renderOnWire(<Snoozed />);
  expect(buttons('Later')).toEqual(['Open: Later', 'Bring back now']);
  expect(card('Later')!.querySelector('p')!.textContent).toMatch(/^Back /);
  act(() => card('Later')!.querySelector('button')!.click());
  expect(window.location.hash).toContain(`slice=${SLICE}`);
  act(() => card('Later')!.querySelectorAll('button')[1]!.click());
  expect(wire.calls('chat.inbox')).toMatchObject([{ op: 'unsnooze', entityId: 'a' }]);
});

test('each button does what it declares, a host item is triaged by the server (a GitHub alert dismissed with Undo), and a refusal brings the card back', async () => {
  const wire = renderOnWire(<List />);
  await press('Build one', 'Try again');
  expect(wire.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  expect(card('Build one')).toBeUndefined();
  await wire.fail('pipeline.retry', 'It moved on');
  expect(card('Build one')).toBeDefined();

  await press('Audit', 'Dismiss');
  expect(wire.calls('chat.inbox')).toEqual([{ op: 'archive', kind: 'playbook', entityId: 'c', occurrence: '1' }]);
  expect(card('Audit')).toBeUndefined();

  await press('Checks failed on pull request #7', 'Dismiss');
  expect(wire.calls('global.inbox.triage')).toEqual([{ op: 'dismiss', kind: 'github_ci', entityId: 'p1#7', occurrence: 'h1|lint#1' }]);
  expect(wire.calls('chat.inbox')).toHaveLength(1);
  expect(card('Checks failed on pull request #7')).toBeUndefined();
  await wire.answer('global.inbox.triage', { ok: true });
  await act(async () => wire.socket.toasts.get().at(-1)!.action!.run());
  expect(wire.calls('global.inbox.triage').at(-1)).toEqual({ op: 'undismiss', kind: 'github_ci', entityId: 'p1#7', occurrence: 'h1|lint#1' });
  expect(card('Checks failed on pull request #7')).toBeDefined();

  await press('Expired', 'Sign in');
  expect(window.location.hash).toContain('settings=subscriptions');
  await press('Expired', SNOOZE);
  expect(wire.calls('global.inbox.triage')).toMatchObject([{ op: 'dismiss' }, { op: 'undismiss' }, { op: 'snooze', kind: 'sign_in', entityId: 'claude', occurrence: '1' }]);
  expect(card('Expired')).toBeUndefined();
});

test('a GitHub alert hands its pull request to a Quick task, a Worktree or Lead, one press at a time, with no outside comments, then is dismissed on the host and its work opened', async () => {
  const wire = renderOnWire(<List />);
  const title = 'Checks failed on pull request #7';
  await press(title, 'Open: ' + title);
  await press(title, 'Ask Lead');
  const sent = { requestId: 'p1/github_ci:p1#7@h1|lint#1:lead', prNumber: 7, alertKind: 'github_ci', fingerprint: 'h1|lint#1', action: 'lead', includeOutsiderCommentIds: [] };
  expect(wire.calls('external.react')).toEqual([sent]);
  expect(wire.calledIn('external.react')).toEqual(['p1']);
  expect(card(title)!.querySelectorAll('button[disabled]').length).toBeGreaterThan(0);
  // GitHub says the alert changed: the card stays, ready for another press (the panel says why)
  await wire.answer('external.react', { op: 'fault', fault: { code: 'not_found', message: 'This alert has changed.' } });
  expect(buttons(title)).not.toContain('Refresh');
  expect(card(title)!.querySelectorAll('button[disabled]')).toHaveLength(0);
  await press(title, 'Fix in Quick task');
  expect(wire.calls('external.react').at(-1)).toMatchObject({ requestId: 'p1/github_ci:p1#7@h1|lint#1:quick', action: 'quick' });
  await wire.answer('external.react', { op: 'started', started: { linkId: 'l1', kind: 'pr_fix', sliceId: SLICE, sessionId: null, milestoneId: null, repeated: false } });
  expect(card(title)).toBeUndefined();
  // dismissed on the host too, so a reload does not bring it back
  expect(wire.calls('global.inbox.triage')).toEqual([{ op: 'dismiss', kind: 'github_ci', entityId: 'p1#7', occurrence: 'h1|lint#1' }]);
  expect(window.location.hash).toContain(`slice=${SLICE}`);
});

test('stale-alert-refresh retries only the saved read and never repeats the reaction', async () => {
  const wire = await home();
  const first = ROWS[2]!;
  const title = first.item.title;
  const second = { ...first, prNumber: 8, url: 'https://github.com/team/app/pull/8',
    item: { ...first.item, entityId: 'p1#8', title: 'Second PR' } };
  const show = (...items: InboxRowData[]) => wire.show('globalInbox', { projects: [], host: { items: items.map(hosted), snoozed: [] } });
  const conflict = async (name: string) => {
    await press(name, 'Open: ' + name);
    await press(name, 'Open in Prototype');
    await wire.answer('external.react', { op: 'fault', fault: { code: 'conflict', message: 'This alert has changed.' } });
    expect(card(name)!.querySelector('a')!.textContent).toBe('Open on GitHub');
    expect(buttons(name)).not.toContain('Ask Lead');
    await press(name, 'Refresh');
    expect(card(name)!.textContent).toContain('Reading the Inbox');
  };
  await show(first, second);
  await conflict(title);
  expect(wire.views()).toEqual(['projects', 'globalInbox', 'globalInbox']);
  await wire.failView('globalInbox', 'Unavailable');
  expect(card(title)!.querySelector('[role="alert"]')).toBeTruthy();
  await press(title, 'Try again');
  await show(first, second);
  expect(card(title)!.textContent).toContain('Waiting for the next GitHub check');
  await press(title, 'Inbox');
  await conflict('Second PR');
  await show(first, second);
  await press('Second PR', 'Inbox');
  await press(title, 'Open: ' + title);
  expect(card(title)!.textContent).toContain('Waiting for the next GitHub check');
  await press(title, 'Refresh');
  expect(wire.views().filter(name => name === 'globalInbox')).toHaveLength(5);
  await show({ ...first, item: { ...first.item, occurrence: 'new', title: 'New checks' } }, second);
  expect(wire.socket.toasts.get().at(-1)).toMatchObject({ title, body: expect.stringContaining('updated') });
  expect(buttons('New checks')).toContain('Ask Lead');
  await press('New checks', 'Inbox');
  await press('Second PR', 'Open: Second PR');
  expect(card('Second PR')!.textContent).toContain('Waiting for the next GitHub check');
  expect(buttons('Second PR')).not.toContain('Ask Lead');
  await show();
  expect(wire.socket.toasts.get().at(-1)).toMatchObject({ title: 'Second PR', body: expect.stringContaining('no longer') });
  expect(wire.calls('external.react')).toHaveLength(2);
  expect(wire.calls('global.inbox.triage')).toHaveLength(0);
  expect(wire.calls('external.items')).toHaveLength(0);
});
