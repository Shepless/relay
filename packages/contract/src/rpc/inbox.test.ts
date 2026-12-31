import { expect, test } from 'vitest';
import { engineToServer, INBOX_HEAD_CAP, INBOX_HEAD_HIGH_CAP, RPC_CATALOG, viewPatch, viewSub } from '../index';
import { GITHUB_ALERT_KINDS } from '../inbox-policy';

const RUN = '9e8d7c6b-5a49-4382-8170-6f5e4d3c2b1a';

const listed = { kind: 'question', entityId: 'q', occurrence: '1', title: 'Which colour?', subtitle: 'Lead', occurredAt: 1, readAt: null };
const item = {
  ...listed, priority: 'high', badge: 'Question', canDismiss: false, canSnooze: true, alertKey: 'highQuestion',
  actions: [{ verb: 'answer', label: 'Answer', cardId: 4, choices: ['Teal', 'Purple'] }, { verb: 'open', label: 'Close' }],
};
const head = (items: readonly object[]) => ({ type: 'view.patch', subId: 's', rev: 1, view: { name: 'inbox', value: { items, counts: { high: 1, normal: 0, low: 0 }, more: [], snoozed: [] } } });
const accepts = (value: object): boolean => viewPatch.safeParse(head([value])).ok;

test('held builds can ask Lead or open the relevant settings section', () => {
  const held = { ...item, kind: 'slice', alertKey: 'highHeldBuild' };
  for (const action of [
    { verb: 'ask_lead', label: 'Ask Lead' },
    { verb: 'open_settings', label: 'Open Subscriptions', section: 'subscriptions' },
    { verb: 'open_settings', label: 'Edit workflow', section: 'workflows' },
  ]) {
    const patch = head([{ ...held, actions: [action] }]);
    expect(viewPatch.parse(patch)).toEqual(patch);
  }
  expect(accepts({ ...held, actions: [{ verb: 'open_settings', label: 'Open', section: 'unknown' }] })).toBe(false);
});

test('an item declares its priority, badge, what it allows and one or two buttons, all together, with at most one thing to view', () => {
  expect(viewPatch.parse(head([item]))).toEqual(head([item]));
  for (const [kind, alertKey, canDismiss, canSnooze] of [
    ['slice', 'highHeldBuild', false, true],
    ['playbook', 'highApproval', false, true],
    ['playbook', 'highFailedRun', true, true],
    ['chat', 'highReminder', true, true],
    ['baseline', 'highBaselineFailed', false, true],
    ['worker_join', 'highApproval', false, true],
    ['github_ci', 'highGithubCi', true, false],
    ['github_review', 'highGithubReview', true, false],
    ['github_conflict', 'highGithubConflict', true, false],
  ] as const) {
    const valid = { ...item, kind, alertKey, canDismiss, canSnooze };
    expect(accepts(valid), kind).toBe(true);
    expect(accepts({ ...valid, canDismiss: !canDismiss }), kind).toBe(false);
    expect(accepts({ ...valid, canSnooze: !canSnooze }), kind).toBe(false);
    expect(accepts({ ...valid, kind: 'question' }), alertKey).toBe(false);
  }
  for (const attachment of [
    { kind: 'code', label: 'View code', sliceId: '0b0f9d5e-2c1a-4f6e-9a7b-1c2d3e4f5a6b' },
    { kind: 'design', label: 'View design', path: 'designs/inbox.html' },
  ]) expect(accepts({ ...item, attachment }), attachment.kind).toBe(true);
  const unbadged = Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'badge'));
  for (const [why, refused] of Object.entries({
    'no badge': unbadged,
    'no capabilities': listed,
    'no button': { ...item, actions: [] },
    'three buttons': { ...item, actions: [...item.actions, item.actions[1]] },
    'an unknown priority': { ...item, priority: 'urgent' },
    'an unknown kind': { ...item, kind: 'constructor' },
    'a slice asking for approval': { ...item, kind: 'slice', alertKey: 'highApproval' },
    'a playbook using a chat reminder': { ...item, kind: 'playbook', alertKey: 'highReminder', canDismiss: true },
    'a path outside the records': { ...item, attachment: { kind: 'report', label: 'View report', path: '../secrets' } },
  })) expect(accepts(refused), why).toBe(false);
});

test('a head carries every High item up to its cap and fifty others beside them', () => {
  const headOf = (high: number, other: number) => ({
    items: [...Array<object>(high).fill(item), ...Array<object>(other).fill({ ...item, kind: 'playbook', priority: 'normal', alertKey: 'highFailedRun', canDismiss: true })]
      .map((each) => ({ ...each, snoozedUntil: null })),
    counts: { high },
  });
  const parses = (value: object): boolean => engineToServer.safeParse({ type: 'sync.inbox', head: value }).ok;
  expect(parses(headOf(INBOX_HEAD_HIGH_CAP, INBOX_HEAD_CAP))).toBe(true);
  expect(parses(headOf(INBOX_HEAD_HIGH_CAP + 1, 0))).toBe(false);
  expect(parses(headOf(0, INBOX_HEAD_CAP + 1))).toBe(false);
});

test('Home lists host and preview items and triages them by the version it listed; a run is followed by id', () => {
  const hostItem = { projectId: 'p1', item: { ...item, kind: 'preview_down', badge: 'Preview down', alertKey: 'highPreviewDown', actions: [{ verb: 'restart_preview', label: 'Restart preview' }] } };
  const host = { items: [hostItem], snoozed: [{ ...hostItem, until: 9 }] };
  const patch = { type: 'view.patch', subId: 's', rev: 1, view: { name: 'globalInbox', value: { host, projects: [] } } };
  expect(viewPatch.parse(patch)).toEqual(patch);

  const triage = RPC_CATALOG['global.inbox.triage'].input;
  const ref = { kind: 'sign_in', entityId: 'claude', occurrence: '3' };
  const github = { kind: 'github_ci', entityId: 'pr-7', occurrence: 'abc' };
  for (const input of [{ op: 'snooze', ...ref, until: 9 }, { op: 'unsnooze', ...ref }, { op: 'dismiss', ...github }, { op: 'undismiss', ...github }]) {
    expect(triage.parse(input)).toEqual(input);
  }
  // only a GitHub alert may be put away, and it is never snoozed
  expect(triage.safeParse({ op: 'dismiss', ...ref }).ok).toBe(false);
  for (const kind of [...GITHUB_ALERT_KINDS, 'unknown']) {
    expect([triage.safeParse({ op: 'snooze', ...github, kind, until: 9 }).ok, triage.safeParse({ op: 'unsnooze', ...github, kind }).ok]).toEqual([false, false]);
  }
  // every other host item stops work, so none can be put away
  expect(triage.safeParse({ op: 'archive', ...ref }).ok).toBe(false);
  expect(RPC_CATALOG['chat.inbox'].input.safeParse({ op: 'markRead', ...ref, upToOrdinal: 12 }).ok).toBe(true);

  const followed = { type: 'view.sub', subId: 's', view: { name: 'workRail', projectId: 'p1', runId: RUN } };
  expect(viewSub.parse(followed)).toEqual(followed);
});
