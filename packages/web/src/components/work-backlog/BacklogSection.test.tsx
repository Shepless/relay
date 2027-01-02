// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../../transport/fake-wire';
import { BacklogSection } from './BacklogSection';

const SLICE = '11111111-1111-4111-8111-111111111111';
const SETTINGS = { op: 'settings', settings: { workSource: 'github', githubPrAlerts: true, githubIssueFilter: {} } };
const row = (number: number, over: object = {}) => ({
  remoteId: `I_${number}`, number, title: `Issue ${number}`, state: 'open', url: `https://github.com/acme/app/issues/${number}`,
  labels: ['bug'], author: 'ana', updatedAt: 1, commentCount: 2, linkId: null, ...over,
});
const comment = (id: string, outsider: boolean) => ({ id, author: outsider ? 'stranger' : 'ana', team: !outsider, outsider, label: outsider ? 'Outside contributor' : null, body: `Said by ${id}`, createdAt: 1 });
const inspected = (over: object = {}) => ({ op: 'inspect', row: row(412), body: 'It crashes on save.', comments: [comment('c1', false), comment('c2', true)], link: null, ...over });

const type = (input: HTMLInputElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const press = (label: string) => act(async () => {
  Array.from(document.querySelectorAll<HTMLElement>('button,[role="radio"],[role="button"]')).find((each) => (each.getAttribute('aria-label') ?? each.textContent)?.includes(label))!.click();
});

afterEach(unmountPages);

test('a GitHub project lists its issues read-only with Open/Started/Mine, search, and a Started mark on linked ones', async () => {
  const wire = renderOnWire(<BacklogSection projectId="p1" />);
  await wire.answer('external.items', SETTINGS);
  expect(wire.calls('external.items').at(-1)).toEqual({ op: 'list', filter: 'open' });
  await wire.answer('external.items', { op: 'list', rows: [row(412, { linkId: 'l1' }), row(413)], next: null, total: 2 });
  const text = document.body.textContent!;
  expect(text).toContain('acme/app');
  expect(text).toContain('Read-only here. Edit issues on GitHub.');
  expect(text).toContain('#412');
  expect(document.querySelector('[data-item="I_412"]')!.textContent).toContain('Started');
  expect(document.querySelector('[data-item="I_413"]')!.textContent).not.toContain('Started');

  await press('Mine');
  expect(wire.calls('external.items').at(-1)).toEqual({ op: 'list', filter: 'mine' });
  const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  await type(search, 'crash');
  await act(async () => search.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(wire.calls('external.items').at(-1)).toEqual({ op: 'list', filter: 'mine', search: 'crash' });
  // emptying the box shows every issue again at once
  await type(search, '');
  expect(wire.calls('external.items').at(-1)).toEqual({ op: 'list', filter: 'mine' });
});

test('GitHub faults preserve saved copies and an unavailable work source retries before opening the local backlog', async () => {
  const wire = renderOnWire(<BacklogSection projectId="p1" />);
  await wire.answer('external.items', SETTINGS);
  await wire.answer('external.items', { op: 'fault', fault: { code: 'offline', message: 'No network.' } });
  expect(document.body.textContent).toContain('GitHub is not reachable right now. No network.');
  await press('Try again');
  expect(wire.calls('external.items').filter((input) => (input as { op: string }).op === 'list')).toHaveLength(2);
  await wire.answer('external.items', { op: 'fault', fault: { code: 'signed_out', message: 'Sign in to GitHub.' } });
  expect(document.body.textContent).toContain('Sign in to GitHub.');
  expect(document.body.textContent).not.toContain('not reachable');
  // saved copies of started issues stand in, marked as such
  await press('Try again');
  await wire.answer('external.items', { op: 'list', rows: [row(412, { linkId: 'l1' })], next: null, total: 1, offline: { code: 'offline', message: 'No network.' } });
  expect(document.querySelector('[role="status"]')!.textContent).toBe('GitHub is not reachable right now. No network. Showing saved copies of issues already started.');
  expect(document.body.textContent).toContain('1 saved');
  expect(document.querySelector('[data-item="I_412"]')).not.toBeNull();

  unmountPages();
  const local = renderOnWire(<BacklogSection projectId="p2" />);
  await local.fail('external.items', 'Could not read settings');
  const problem = 'The saved work choice "jira" is not available. Choose another or reset it to use relay-local.';
  await local.answer('integrations.bindings', {
    deployment: { target: { integrationKey: 'relay', mode: 'none' }, source: 'saved', problem: null },
    preview: { integrationKey: 'local-docker', connectionId: null, source: 'default' },
    events: { integrationKey: 'relay', connectionId: null, source: 'default' },
    work: { integrationKey: 'jira', connectionId: null, source: 'saved', problem },
  });
  expect(document.body.textContent).toContain('Backlog unavailable');
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(problem);
  expect(document.querySelector('[aria-label="Search backlog"]')).toBeNull();
  const initialCalls = local.calls('work.get');
  await press('Try again');
  expect(local.calls('external.items')).toEqual([{ op: 'settings_get' }, { op: 'settings_get' }]);
  expect(local.calls('work.get')).toEqual(initialCalls);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(problem);
  expect(document.querySelector<HTMLButtonElement>('section[aria-label="Backlog"] button')?.disabled).toBe(true);
  await local.fail('external.items', 'Still unavailable');
  expect(local.calls('integrations.bindings')).toEqual([{ op: 'get' }]);
  await press('Try again');
  expect(local.calls('work.get')).toEqual(initialCalls);
  await local.answer('external.items', { op: 'settings', settings: { ...SETTINGS.settings, workSource: 'local' } });
  expect(document.body.textContent).not.toContain(problem);
  expect(local.calls('work.get')).toEqual([...initialCalls, { op: 'list' }]);
});

test('an issue opens with labeled comments (outside contributors unchecked), starts only what is ticked, and offers no second start once linked', async () => {
  const wire = renderOnWire(<BacklogSection projectId="p1" />);
  await wire.answer('external.items', SETTINGS);
  await wire.answer('external.items', { op: 'list', rows: [row(412)], next: null, total: 1 });
  await press('Issue 412');
  expect(wire.calls('external.items').at(-1)).toEqual({ op: 'inspect', remoteId: 'I_412' });
  await wire.answer('external.items', inspected());
  const text = document.body.textContent!;
  expect(text).toContain('It crashes on save.');
  expect(text).toContain('Team');
  expect(text).toContain('Outside contributor');
  expect(document.body.querySelectorAll('[role="checkbox"]')).toHaveLength(1);
  expect(document.body.querySelector('[role="checkbox"]')!.getAttribute('aria-checked')).toBe('false');
  expect(document.body.querySelector('a[href="https://github.com/acme/app/issues/412"]')).not.toBeNull();
  for (const choice of ['Quick task', 'Prototype', 'Break into a Plan']) expect(text).toContain(choice);

  await press('Quick task');
  expect(wire.calls('external.items').at(-1)).toMatchObject({ op: 'import', remoteId: 'I_412', destination: 'quick', includeOutsiderCommentIds: [] });
  await wire.fail('external.items', 'Network down');
  await act(async () => document.body.querySelector<HTMLElement>('[role="checkbox"]')!.click());
  await press('Break into a Plan');
  const plan = wire.calls('external.items').at(-1) as { requestId: string };
  expect(plan).toMatchObject({ destination: 'milestone', includeOutsiderCommentIds: ['c2'] });
  await wire.answer('external.items', { op: 'started', started: { linkId: 'l1', kind: 'milestone', sliceId: null, sessionId: null, milestoneId: null, repeated: false } });
  expect(document.body.textContent).toContain('Started as');
  expect(document.body.textContent).not.toContain('Prototype');
});

test('an issue already started shows its linked work, its live status and the way to it, instead of Start choices', async () => {
  const wire = renderOnWire(<BacklogSection projectId="p1" />);
  await wire.answer('external.items', SETTINGS);
  await wire.answer('external.items', { op: 'list', rows: [row(412, { linkId: 'l1' })], next: null, total: 1 });
  await press('Issue 412');
  await wire.answer('external.items', inspected({ link: { linkId: 'l1', remoteId: 'I_412', number: 412, title: 'Issue 412', url: '', sliceId: SLICE, sessionId: null, milestoneId: null } }));
  const started = () => document.querySelector('[aria-label="Started as"]')!;
  expect(started().textContent).toContain('Quick task');
  expect(started().querySelector('[aria-label="Loading status"]')).not.toBeNull();
  await wire.show('quickTasks', { tasks: [{ sliceId: SLICE, title: 'Issue 412', intent: '', state: 'active', hold: null, nextRetryAt: null, currentStep: 'build', workflowSlug: 'bugfix', queuedSeq: null, updatedAt: 1, revision: 1, deliveryBranch: null, prNumber: null, prUrl: null, prState: null, landedBranch: null, releaseId: null }] });
  expect(started().textContent).toContain('Running');
  expect(document.body.textContent).not.toContain('Break into a Plan');
  await act(async () => started().querySelector('button')!.click());
  expect(window.location.hash).toBe(`#/p/p1/work?slice=${SLICE}`);
});

test('the GitHub backlog follows its cursor, saying how many of the total are shown', async () => {
  const wire = renderOnWire(<BacklogSection projectId="p1" />);
  await wire.answer('external.items', SETTINGS);
  await wire.answer('external.items', { op: 'list', rows: [row(1)], next: 'c1', total: 2 });
  expect(document.body.textContent).toContain('1 of 2 open');
  await press('Load more');
  expect(wire.calls('external.items').at(-1)).toEqual({ op: 'list', filter: 'open', cursor: 'c1' });
  await wire.answer('external.items', { op: 'fault', fault: { code: 'offline', message: 'Try again shortly.' } });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('GitHub is not reachable right now. Try again shortly.');
  expect(document.querySelectorAll('[data-item]')).toHaveLength(1);
  await press('Load more');
  await wire.answer('external.items', { op: 'list', rows: [row(2)], next: null, total: 2 });
  expect(document.querySelectorAll('[data-item]')).toHaveLength(2);
  expect(document.body.textContent).toContain('2 open');
  expect(document.body.textContent).not.toContain('Load more');
});
