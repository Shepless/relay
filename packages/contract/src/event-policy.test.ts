import { expect, test } from 'vitest';
import { INBOX_WIRE_RULES } from './inbox-policy';
import {
  DOMAIN_EVENT_KINDS, domainEventKindSchema, eventPolicy, INBOX_TYPES, OWNER_HOLD_CODES, SchemaError, type DomainEvent,
} from './index';

test('every fact has exactly its live context, Inbox eligibility, resolution, permitted Lead summary and subscribers', () => {
  const kinds = new Set<string>();
  const aliases = new Set<string>();
  function check(
    event: DomainEvent | Exclude<DomainEvent, { scope: string }>['kind'],
    source: string, context: string, card: string | null = null, summary: string | null = null,
    subscribers: string[] = [], clears: string | null = null,
  ) {
    const fact = typeof event === 'string' ? { kind: event } : event;
    kinds.add(domainEventKindSchema.parse(fact.kind));
    const rule = eventPolicy(fact);
    const { inbox } = rule;
    const label = JSON.stringify(fact);
    expect([rule.source, rule.context, rule.clears, rule.summary, rule.wakesLead, rule.subscribers], label)
      .toEqual([source, context, clears, summary, summary !== null, subscribers]);
    expect(inbox && [inbox.type, inbox.wire, inbox.eligibility].join('/'), label).toBe(card);
    // A listener must never schedule its own output, even through a second subscription.
    if (rule.source === 'architecture' || rule.source === 'playbook') {
      expect(rule.subscribers.every(listener => listener === 'lead' || listener === 'conversation'), label).toBe(true);
    }
    if (inbox) {
      const expected = INBOX_TYPES[inbox.type];
      const wire = INBOX_WIRE_RULES.get(inbox.wire)?.find((item) => item.alertKey === expected.alertKey);
      expect(inbox, label).toMatchObject({ ...wire, canDismiss: !expected.blocker, canSnooze: expected.snoozable });
      aliases.add(`${inbox.wire}/${inbox.alertKey}`);
    }
  }

  for (const kind of ['owner.message', 'owner.reply', 'owner.retry', 'owner.ask_lead'] as const) check(kind, 'owner', 'primary');
  check('lead.question_open', 'chat', 'conversation', 'question/question/open');
  check('lead.approval_open', 'chat', 'conversation', 'approval/approval/open');
  for (const scope of OWNER_HOLD_CODES) check({ kind: 'slice.held', scope }, 'pipeline', 'work', 'held_build/slice/unfolded');
  for (const scope of ['quota', 'baseline_failing', 'stopped'] as const) check({ kind: 'slice.held', scope }, 'pipeline', 'work');
  check({ kind: 'slice.completed', scope: 'standalone_quick' }, 'pipeline', 'work', null, 'quick', ['lead']);
  for (const scope of ['batch', 'milestone'] as const) {
    check({ kind: 'slice.completed', scope }, 'pipeline', 'work');
  }
  check('milestone.completed', 'pipeline', 'work', null, 'milestone', ['lead']);
  check('batch.completed', 'pipeline', 'work', null, 'batch', ['lead']);
  check('milestone.landed', 'pipeline', 'work');
  check('milestone.target_reached', 'pipeline', 'work', null, null, ['audit:milestone_completed']);
  check('pr.checks_failed', 'github', 'work', 'github_ci/github_ci/open');
  check('pr.review_commented', 'github', 'work', 'github_review/github_review/open');
  check('pr.conflicting', 'github', 'work', 'github_conflict/github_conflict/open');
  for (const kind of ['pr.merged', 'pr.closed'] as const) check(kind, 'github', 'work', null, null, [], 'pr');
  for (const kind of ['release.ready', 'release.held'] as const) check(kind, 'release', 'releases', 'release/release/unfolded');
  check('release.shipped', 'release', 'releases', null, null, ['trigger:release_shipped'], 'release');
  check('baseline.failed', 'baseline', 'work', 'baseline_failed/baseline/open', null, ['trigger:baseline_failed']);
  check('baseline.passed', 'baseline', 'work', null, null, [], 'baseline');
  check('preview.unhealthy', 'preview', 'preview', 'preview_down/preview_down/open', null, ['trigger:preview_unhealthy']);
  check('auth.expired', 'auth', 'subscriptions', 'sign_in/sign_in/open');
  check('worker.join_requested', 'worker', 'workers', 'approval/worker_join/open');
  check('playbook.gate_waiting', 'playbook', 'workflows', 'approval/playbook/unfolded');
  check({ kind: 'playbook.completed', scope: 'lead' }, 'playbook', 'workflows', null, 'playbook', ['lead'], 'gate');
  check({ kind: 'playbook.completed', scope: 'conversation' }, 'playbook', 'workflows', null, null, ['conversation'], 'gate');
  check({ kind: 'playbook.failed', scope: 'lead' }, 'playbook', 'workflows', 'failed_run/playbook/open', 'playbook', ['lead'], 'gate');
  check({ kind: 'playbook.failed', scope: 'conversation' }, 'playbook', 'workflows', 'failed_run/playbook/open', null, ['conversation'], 'gate');
  check('playbook.stopped', 'playbook', 'workflows', null, null, [], 'gate');
  for (const kind of ['abtest.completed', 'abtest.failed'] as const) check(kind, 'abtest', 'workflows', null, 'scorecard', ['lead']);
  check('abtest.stopped', 'abtest', 'workflows');
  check('architecture.audit_ready', 'architecture', 'architecture', null, 'audit', ['lead']);
  check('architecture.scan_skipped', 'architecture', 'architecture');
  check({ kind: 'reminder.due', scope: 'lead' }, 'reminder', 'primary', 'reminder/chat/unread', 'reminder', ['lead']);
  check({ kind: 'reminder.due', scope: 'conversation' }, 'reminder', 'conversation', 'reminder/chat/unread', null, ['conversation']);
  check('pair.replied', 'pair', 'pairing', 'reminder/chat/unread');

  expect([...kinds].sort()).toEqual([...DOMAIN_EVENT_KINDS].sort());
  expect(aliases).toEqual(new Set([...INBOX_WIRE_RULES].flatMap(([kind, rules]) => rules.map((rule) => `${kind}/${rule.alertKey}`))));
});

test('unknown facts and missing or mismatched scopes cannot grant a wake', () => {
  for (const invalid of [
    { kind: '__proto__' }, { kind: 'constructor' }, { kind: 'abtest.applied' }, { kind: 'playbook.cancelled' },
    { kind: 'slice.completed' }, { kind: 'slice.completed', scope: 'quick' }, { kind: 'slice.held', scope: 'unknown' },
    { kind: 'reminder.due', scope: 'primary' }, { kind: 'release.ready', scope: 'lead' },
  ]) expect(() => eventPolicy(invalid as DomainEvent)).toThrow(SchemaError);
});
