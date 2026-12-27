import { expect, test } from 'vitest';
import {
  ACTION_INBOX_TYPES, canDismiss, compareInboxItems, INBOX_ALERT_KEYS, INBOX_GROUP_LABELS, INBOX_GROUPS, INBOX_PRIORITIES, INBOX_TYPES,
  inboxDestination, inboxGroupOf, isBlockingAlert, type InboxDestination, type InboxGroup, type InboxPriority,
} from './index';

const item = (priority: InboxPriority, occurredAt: number, entityId: string, kind = 'slice') => ({ priority, occurredAt, kind, entityId, occurrence: '1' });

test('High comes first, newest first within a priority, and equal times keep one order whatever order they were read in', () => {
  const ordered = [item('high', 1, 'b'), item('normal', 9, 'a', 'chat'), item('normal', 9, 'a'), item('normal', 9, 'b'), item('low', 99, 'a')];
  expect([...ordered].reverse().sort(compareInboxItems)).toEqual(ordered);
  expect([item('high', 1, 'old'), item('high', 2, 'new')].sort(compareInboxItems).map((each) => each.entityId)).toEqual(['new', 'old']);
});

test('every type rings a switch grouped under its own priority, and no live blocker can be dismissed', () => {
  expect(new Set(INBOX_ALERT_KEYS).size).toBe(Object.keys(INBOX_TYPES).length);
  for (const rule of Object.values(INBOX_TYPES)) {
    expect(INBOX_PRIORITIES.find((priority) => rule.alertKey.startsWith(priority)), rule.badge).toBe(rule.priority);
    expect(canDismiss({ canDismiss: true, alertKey: rule.alertKey }), rule.badge).toBe(!rule.blocker);
    expect(isBlockingAlert(rule.alertKey), rule.badge).toBe(rule.blocker);
  }
  expect(Object.entries(INBOX_TYPES).filter(([, rule]) => rule.blocker).map(([type]) => type))
    .toEqual(['question', 'approval', 'release', 'held_build', 'preview_down', 'sign_in']);
  expect(canDismiss({ canDismiss: false, alertKey: 'normalReport' })).toBe(false);
});

test('every type that asks for action has its group, shown in one fixed order', () => {
  const grouped: Partial<Record<InboxGroup, string[]>> = {};
  for (const type of ACTION_INBOX_TYPES) (grouped[inboxGroupOf(INBOX_TYPES[type].alertKey)] ??= []).push(type);
  expect(INBOX_GROUPS.map((group) => [INBOX_GROUP_LABELS[group], grouped[group]])).toEqual([
    ['Decisions & approvals', ['question', 'approval']],
    ['Releases', ['release']],
    ['Blocked work', ['held_build', 'failed_run']],
    ['System & access', ['sign_in', 'preview_down']],
    ['Reminders', ['reminder']],
  ]);
  expect(inboxGroupOf('normalReport')).toBe('system');
});

test('each item opens somewhere real, an old run with no chat in the run inspector', () => {
  const cases: [Parameters<typeof inboxDestination>[0], InboxDestination][] = [
    [{ kind: 'failedPlaybook', entityId: 'r', runId: 'r' }, { to: 'run', runId: 'r' }],
    [{ kind: 'failedPlaybook', entityId: 'r', runId: 'r', sessionId: 's' }, { to: 'chat', sessionId: 's' }],
    [{ kind: 'slice', entityId: 'x', sliceId: 'x' }, { to: 'slice', sliceId: 'x' }],
    [{ kind: 'trigger', entityId: 't', runId: 'r' }, { to: 'triggers', triggerId: 't', runId: 'r' }],
    [{ kind: 'release', entityId: 'x', releaseId: 'v', sessionId: 's' }, { to: 'releases', releaseId: 'v' }],
    [{ kind: 'checks', entityId: 'checks' }, { to: 'efficiency' }],
    [{ kind: 'preview_down', entityId: 'p' }, { to: 'preview' }],
    [{ kind: 'sign_in', entityId: 'claude' }, { to: 'settings', section: 'subscriptions' }],
    [{ kind: 'connection', entityId: 'mcp:docs' }, { to: 'settings', section: 'connections' }],
    [{ kind: 'worker_join', entityId: 'r' }, { to: 'settings', section: 'server.workers' }],
    [{ kind: 'constructor', entityId: 'x' }, { to: 'lead' }],
  ];
  for (const [from, to] of cases) expect(inboxDestination(from), from.kind).toEqual(to);
});
