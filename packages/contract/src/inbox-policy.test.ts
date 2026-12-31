import { expect, test } from 'vitest';
import { INBOX_WIRE_RULES } from './inbox-policy';
import {
  canDismiss, compareInboxItems, INBOX_ALERT_KEYS, INBOX_GROUP_LABELS, INBOX_GROUPS, INBOX_PRIORITIES, INBOX_TYPES,
  inboxDestination, inboxGroupOf, inboxSenderOf, isBlockingAlert, type InboxDestination, type InboxGroup, type InboxPriority,
  type InboxSenderKind,
} from './index';

const item = (priority: InboxPriority, occurredAt: number, entityId: string, kind = 'slice') => ({ priority, occurredAt, kind, entityId, occurrence: '1' });

test('High comes first, newest first within a priority, and equal times keep one order whatever order they were read in', () => {
  const ordered = [item('high', 1, 'b'), item('normal', 9, 'a', 'chat'), item('normal', 9, 'a'), item('normal', 9, 'b'), item('low', 99, 'a')];
  expect([...ordered].reverse().sort(compareInboxItems)).toEqual(ordered);
  expect([item('high', 1, 'old'), item('high', 2, 'new')].sort(compareInboxItems).map((each) => each.entityId)).toEqual(['new', 'old']);
});

test('every type rings a switch grouped under its own priority, and no live blocker can be dismissed', () => {
  expect(new Set(INBOX_ALERT_KEYS).size).toBe(Object.keys(INBOX_TYPES).length);
  expect(INBOX_WIRE_RULES.get('worker_join')).toEqual([{ ...INBOX_TYPES.approval, badge: 'Worker request' }]);
  expect(new Set([...INBOX_WIRE_RULES.values()].flat().map((rule) => rule.alertKey))).toEqual(new Set(INBOX_ALERT_KEYS));
  for (const rule of Object.values(INBOX_TYPES)) {
    expect(INBOX_PRIORITIES.find((priority) => rule.alertKey.startsWith(priority)), rule.badge).toBe(rule.priority);
    expect(canDismiss({ canDismiss: true, alertKey: rule.alertKey }), rule.badge).toBe(!rule.blocker);
    expect(isBlockingAlert(rule.alertKey), rule.badge).toBe(rule.blocker);
  }
  expect(Object.entries(INBOX_TYPES).filter(([, rule]) => rule.blocker).map(([type]) => type))
    .toEqual(['question', 'approval', 'release', 'held_build', 'sign_in', 'preview_down', 'baseline_failed']);
  // a GitHub pull-request alert may be dismissed but never snoozed, and it is the only kind that may not be
  expect(Object.entries(INBOX_TYPES).filter(([, rule]) => !rule.snoozable).map(([type, rule]) => [type, rule.priority, rule.blocker]))
    .toEqual([['github_review', 'high', false], ['github_ci', 'high', false], ['github_conflict', 'high', false]]);
  expect(canDismiss({ canDismiss: false, alertKey: 'highFailedRun' })).toBe(false);
});

test('the Inbox has each action type once, each in its group, shown in one fixed order', () => {
  const grouped: Partial<Record<InboxGroup, string[]>> = {};
  for (const [type, rule] of Object.entries(INBOX_TYPES)) (grouped[inboxGroupOf(rule.alertKey)] ??= []).push(type);
  expect(INBOX_GROUPS.map((group) => [INBOX_GROUP_LABELS[group], grouped[group]])).toEqual([
    ['Decisions & approvals', ['question', 'approval', 'github_review']],
    ['Releases', ['release']],
    ['Blocked work', ['held_build', 'failed_run', 'github_ci', 'github_conflict']],
    ['System & access', ['sign_in', 'preview_down', 'baseline_failed']],
    ['Reminders', ['reminder']],
  ]);
});

test('every Inbox kind identifies its sender, including the pull request when known', () => {
  const labels = {
    question: 'Lead', approval: 'Lead', chat: 'Lead', slice: 'Build', playbook: 'Playbook', release: 'Release',
    github_ci: 'GitHub', github_review: 'GitHub', github_conflict: 'GitHub', worker_join: 'Worker',
    sign_in: 'Host', preview_down: 'Host', baseline: 'Host',
  };
  expect(new Set(Object.keys(labels))).toEqual(new Set(INBOX_WIRE_RULES.keys()));
  for (const [kind, label] of Object.entries(labels)) {
    expect(inboxSenderOf({ kind }), kind).toEqual({ kind: label.toLowerCase(), label });
  }
  expect(inboxSenderOf({ kind: 'github_review', prNumber: 42 })).toEqual({ kind: 'github', label: 'GitHub · PR #42' });
  expect(inboxSenderOf({ kind: 'chat', paired: true })).toEqual({ kind: 'worktree', label: 'Worktree' });
});

test.each(['question', 'approval'])('%s prefers paired work, then release, run and build', kind => {
  const build = { kind, sliceId: 's' };
  const run = { ...build, runId: 'r' };
  const release = { ...run, releaseId: 'v' };
  const cases: [Parameters<typeof inboxSenderOf>[0], InboxSenderKind, string][] = [
    [build, 'build', 'Build'],
    [run, 'playbook', 'Playbook'],
    [release, 'release', 'Release'],
    [{ ...release, paired: true }, 'worktree', 'Worktree'],
  ];
  for (const [from, sender, label] of cases) expect(inboxSenderOf(from), label).toEqual({ kind: sender, label });
});

test('each item opens somewhere real, an old run with no chat in the run inspector', () => {
  const cases: [Parameters<typeof inboxDestination>[0], InboxDestination][] = [
    [{ kind: 'failedPlaybook', runId: 'r' }, { to: 'run', runId: 'r' }],
    [{ kind: 'failedPlaybook', runId: 'r', sessionId: 's' }, { to: 'chat', sessionId: 's' }],
    [{ kind: 'question', sessionId: 's', paired: true }, { to: 'worktree', sessionId: 's' }],
    [{ kind: 'slice', sliceId: 'x' }, { to: 'slice', sliceId: 'x' }],
    [{ kind: 'release', releaseId: 'v', sessionId: 's' }, { to: 'releases', releaseId: 'v' }],
    [{ kind: 'approval', releaseId: 'v', sessionId: 's' }, { to: 'releases', releaseId: 'v' }],
    [{ kind: 'preview_down' }, { to: 'preview' }],
    [{ kind: 'sign_in' }, { to: 'settings', section: 'subscriptions' }],
    [{ kind: 'worker_join' }, { to: 'settings', section: 'workers' }],
    [{ kind: 'constructor' }, { to: 'lead' }],
  ];
  for (const [from, to] of cases) expect(inboxDestination(from), from.kind).toEqual(to);
});
