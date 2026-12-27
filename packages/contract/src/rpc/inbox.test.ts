import { expect, test } from 'vitest';
import { engineToServer, INBOX_HEAD_CAP, INBOX_HEAD_HIGH_CAP, RPC_CATALOG, viewPatch, viewSub } from '../index';

const RUN = '9e8d7c6b-5a49-4382-8170-6f5e4d3c2b1a';

const listed = { kind: 'question', entityId: 'q', occurrence: '1', title: 'Which colour?', subtitle: 'Lead', occurredAt: 1, readAt: null };
const item = {
  ...listed, priority: 'high', badge: 'Question', canDismiss: false, canSnooze: true, alertKey: 'highQuestion',
  actions: [{ verb: 'answer', label: 'Answer', cardId: 4, choices: ['Teal', 'Purple'] }, { verb: 'open', label: 'Close' }],
};
const head = (items: readonly object[]) => ({ type: 'view.patch', subId: 's', rev: 1, view: { name: 'inbox', value: { items, counts: { high: 1, normal: 0, low: 0 }, more: [], done: [], snoozed: [] } } });
const accepts = (value: object): boolean => viewPatch.safeParse(head([value])).ok;

test('an item declares its priority, badge, what it allows and one or two buttons, all together, with at most one thing to view', () => {
  expect(viewPatch.parse(head([item]))).toEqual(head([item]));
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
    'a dismissible blocker': { ...item, canDismiss: true },
    'a path outside the records': { ...item, attachment: { kind: 'report', label: 'View report', path: '../secrets' } },
  })) expect(accepts(refused), why).toBe(false);
});

test('a head carries every High item up to its cap and fifty others beside them', () => {
  const headOf = (high: number, other: number) => ({
    items: [...Array<object>(high).fill(item), ...Array<object>(other).fill({ ...item, priority: 'normal', alertKey: 'normalReply', canDismiss: true })]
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
  const host = { items: [hostItem], snoozed: [{ ...hostItem, until: 9 }], done: [{ ...hostItem, at: 2 }] };
  const patch = { type: 'view.patch', subId: 's', rev: 1, view: { name: 'globalInbox', value: { host, projects: [] } } };
  expect(viewPatch.parse(patch)).toEqual(patch);

  const triage = RPC_CATALOG['global.inbox.triage'].input;
  const ref = { kind: 'sign_in', entityId: 'claude', occurrence: '3' };
  for (const input of [{ op: 'snooze', ...ref, until: 9 }, { op: 'unsnooze', ...ref }, { op: 'archive', ...ref }, { op: 'unarchive', ...ref }]) {
    expect(triage.parse(input)).toEqual(input);
  }
  expect(triage.safeParse({ op: 'archive', kind: 'sign_in', entityId: 'claude' }).ok).toBe(false);
  expect(RPC_CATALOG['chat.inbox'].input.safeParse({ op: 'markRead', ...ref, upToOrdinal: 12 }).ok).toBe(true);
  const clears = (priority: string) => RPC_CATALOG['chat.inbox'].input.safeParse({ op: 'archivePriority', priority }).ok;
  expect([clears('normal'), clears('low'), clears('high')]).toEqual([true, true, false]);

  const followed = { type: 'view.sub', subId: 's', view: { name: 'workRail', projectId: 'p1', runId: RUN } };
  expect(viewSub.parse(followed)).toEqual(followed);
});
