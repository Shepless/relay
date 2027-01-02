import { describe, expect, it, test } from 'vitest';
import { INBOX_WIRE_RULES } from '../src/inbox-policy';
import {
  assertTransition,
  canDismiss,
  canTransition,
  checkSignOff,
  compareInboxItems,
  type DispatchId,
  DOMAIN_EVENT_KINDS,
  type DomainEvent,
  domainEventKindSchema,
  eventPolicy,
  HOLD_CODES,
  type HoldCode,
  INBOX_ALERT_KEYS,
  INBOX_GROUP_LABELS,
  INBOX_GROUPS,
  INBOX_PRIORITIES,
  INBOX_TYPES,
  inboxDestination,
  type InboxDestination,
  type InboxGroup,
  inboxGroupOf,
  type InboxPriority,
  type InboxSenderKind,
  inboxSenderOf,
  isBlockingAlert,
  isDone,
  isHoldCode,
  isId,
  isInFlight,
  isLifecycleState,
  isOwnerHoldCode,
  LIFECYCLE_STATES,
  type LifecycleState,
  type MilestoneId,
  needsOwner,
  OWNER_HOLD_CODES,
  type RunId,
  SchemaError,
  type SessionId,
  type SliceHold,
  type SliceId,
  type SliceStatus,
  sliceStatusOf,
  SYSTEM_HOLD_CODES,
} from '../src/index';
import { computeSliceWaves } from '../src/slice-waves';

describe('lifecycle', () => {
  test('only the five lifecycle states are states; retired and v2 names are not', () => {
    expect(LIFECYCLE_STATES).toEqual(['planned', 'queued', 'active', 'completed', 'released']);
    expect(LIFECYCLE_STATES.every(isLifecycleState)).toBe(true);
    expect(['awaiting_gate', 'merged', 'done', 'Planned', ''].some(isLifecycleState)).toBe(false);
  });

  test('exactly the six listed moves pass the allowlist; every other pair is refused', () => {
    const allowed = new Set([
      'planned>queued', 'queued>active', 'queued>planned', 'active>completed', 'active>planned', 'completed>released',
    ]);
    for (const from of LIFECYCLE_STATES) {
      for (const to of LIFECYCLE_STATES) {
        const legal = allowed.has(`${from}>${to}`);
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(legal);
        if (legal) expect(() => assertTransition(from, to)).not.toThrow();
        else expect(() => assertTransition(from, to)).toThrow(`${from} -> ${to}`);
      }
    }
  });

  test('canonical IDs are lowercase UUIDs; v2 hex plan ids and other forms are refused', () => {
    expect(isId('slice', '3ee14b36-3683-4423-9eec-5da906c85dea')).toBe(true);
    expect(['3EE14B36-3683-4423-9EEC-5DA906C85DEA', 'a5b84980d27e', 'M29', ''].some((v) => isId('slice', v))).toBe(false);
  });

  test('ID kinds do not mix: one kind of ID is refused where another is due (checked by tsc)', () => {
    const raw = '3ee14b36-3683-4423-9eec-5da906c85dea';
    if (!isId('run', raw)) throw new Error('expected a canonical id');
    const run: RunId = raw;
    // @ts-expect-error a RunId is not a SliceId
    const slice: SliceId = run;
    // @ts-expect-error a plain string is not a MilestoneId
    const milestone: MilestoneId = 'M29';
    // @ts-expect-error a SessionId is not a DispatchId
    const dispatch: DispatchId = run as SessionId;
    void [slice, milestone, dispatch]; // referenced so the @ts-expect-error lines above are the assertions
  });
});

describe('slice-status', () => {
  const hold = (code: HoldCode): SliceHold => ({ code, reason: `held: ${code}`, since: 1 });

  test('hold codes split into owner, system and stop, and the guards accept exactly their own set', () => {
    expect([...HOLD_CODES].sort()).toEqual([...OWNER_HOLD_CODES, ...SYSTEM_HOLD_CODES, 'stopped'].sort());
    for (const code of HOLD_CODES) {
      expect(isHoldCode(code), code).toBe(true);
      expect(isOwnerHoldCode(code), code).toBe((OWNER_HOLD_CODES as readonly string[]).includes(code));
    }
    expect(['tired', 'no_available_model', 'quota_exhausted', ''].some(isHoldCode)).toBe(false);
  });

  test('status follows strict precedence: terminal > hold > retry > building > queued > planned', () => {
    // Terminal beats any hold or retry.
    expect(sliceStatusOf({ state: 'released', hold: hold('quota'), nextRetryAt: 5 })).toEqual({ kind: 'released', label: 'Released' });
    expect(sliceStatusOf({ state: 'completed', hold: hold('merge_failed') })).toEqual({ kind: 'merged', label: 'Merged' });
    // A hold beats a due retry, and keeps its fixed label, reason and queued flag.
    const held: Array<[HoldCode, SliceStatus]> = [
      ['waiting_owner', { kind: 'waiting_owner', label: 'Ready for review', code: 'waiting_owner', reason: 'held: waiting_owner', queued: false }],
      ['owner_requested', { kind: 'waiting_owner', label: 'Needs sign-off', code: 'owner_requested', reason: 'held: owner_requested', queued: false }],
      ['needs_decision', { kind: 'waiting_owner', label: 'Needs decision', code: 'needs_decision', reason: 'held: needs_decision', queued: false }],
      ['no_model', { kind: 'waiting_owner', label: 'No model ready', code: 'no_model', reason: 'held: no_model', queued: false }],
      ['no_reviewer', { kind: 'waiting_owner', label: 'Reviewer needed', code: 'no_reviewer', reason: 'held: no_reviewer', queued: false }],
      ['escalation_exhausted', { kind: 'waiting_owner', label: 'Build stuck', code: 'escalation_exhausted', reason: 'held: escalation_exhausted', queued: false }],
      ['check_did_not_run', { kind: 'waiting_owner', label: 'Checks couldn’t run', code: 'check_did_not_run', reason: 'held: check_did_not_run', queued: false }],
      ['merge_failed', { kind: 'waiting_owner', label: 'Merge conflict', code: 'merge_failed', reason: 'held: merge_failed', queued: false }],
      ['quota', { kind: 'held', label: 'Paused · usage limit', code: 'quota', reason: 'held: quota', queued: false }],
      ['baseline_failing', { kind: 'held', label: 'Main branch failing', code: 'baseline_failing', reason: 'held: baseline_failing', queued: false }],
      ['stopped', { kind: 'stopped', label: 'Stopped', code: 'stopped', reason: 'held: stopped', queued: false }],
    ];
    expect(held.map(([code]) => code).sort()).toEqual([...HOLD_CODES].sort());
    for (const [code, status] of held) expect(sliceStatusOf({ state: 'active', hold: hold(code), nextRetryAt: 5 }), code).toEqual(status);
    // consistent-signoff-wording: current and saved holds ask for the same decision, independent of delivery.
    const reason = 'Confirm these checks before merging: Owner verified; Docs updated';
    const signOff = checkSignOff(reason);
    expect(signOff).toMatchObject({ heading: 'Confirm checks', action: 'Approve checks', checks: ['Owner verified', 'Docs updated'], question: 'Mark these checks as met and continue?' });
    for (const message of [reason, 'Checks not ruled: manual-ok (Owner verified); docs-ok (Docs updated)']) {
      expect(sliceStatusOf({ state: 'active', hold: { ...hold('owner_requested'), reason: message } }))
        .toMatchObject({ kind: 'waiting_owner', label: 'Needs your sign-off', signOff });
    }
    expect(sliceStatusOf({ state: 'active', hold: { ...hold('needs_decision'), reason } })).not.toHaveProperty('signOff');
    for (const [mode, heading, next] of [
      ['direct', 'Confirm checks before merging', 'merge into the target branch'],
      ['milestone_branch', 'Confirm checks before merging', 'merge into the milestone branch'],
      ['pull_request', 'Confirm checks before opening a pull request', 'open a pull request'],
      ['pr_fix', 'Confirm checks before updating the pull request', 'update the pull request'],
    ] as const) {
      expect(checkSignOff(reason, mode)).toEqual({ ...signOff, heading, question: `Mark these checks as met and ${next}?` });
    }
    // A preflight hold on a queued slice carries queued: true and its hold reason.
    expect(sliceStatusOf({ state: 'queued', hold: { code: 'no_model', reason: 'Configure a coder model', since: 1 } })).toEqual({
      kind: 'waiting_owner', label: 'No model ready', code: 'no_model', reason: 'Configure a coder model', queued: true,
    });
    expect(sliceStatusOf({ state: 'queued', hold: { code: 'quota', reason: 'Rate limit reached', since: 1 } })).toEqual({
      kind: 'held', label: 'Paused · usage limit', code: 'quota', reason: 'Rate limit reached', queued: true,
    });
    expect(sliceStatusOf({ state: 'queued', hold: { code: 'stopped', reason: 'Stopped by owner', since: 1 } })).toEqual({
      kind: 'stopped', label: 'Stopped', code: 'stopped', reason: 'Stopped by owner', queued: true,
    });
    // Unheld: retry beats building; queue position beats planned but never an active slice.
    expect(sliceStatusOf({ state: 'active', hold: null, nextRetryAt: 5 })).toEqual({ kind: 'retrying', label: 'Retrying' });
    expect(sliceStatusOf({ state: 'active', hold: null, nextRetryAt: null }, { queuePosition: 1 })).toEqual({ kind: 'building', label: 'Running' });
    expect(sliceStatusOf({ state: 'queued', hold: null })).toEqual({ kind: 'queued', label: 'Queued', queuePosition: null });
    expect(sliceStatusOf({ state: 'planned', hold: null }, { queuePosition: 3 })).toEqual({ kind: 'queued', label: 'Queued', queuePosition: 3 });
    expect(sliceStatusOf({ state: 'planned', hold: null })).toEqual({ kind: 'planned', label: 'Planned' });
  });

  test('helpers classify every status kind', () => {
    const at = (state: LifecycleState, code: HoldCode | null = null, nextRetryAt: number | null = null) =>
      sliceStatusOf({ state, hold: code === null ? null : hold(code), nextRetryAt });
    const cases: Array<[SliceStatus, { inFlight: boolean; owner: boolean; done: boolean }]> = [
      [at('released'), { inFlight: false, owner: false, done: true }],
      [at('completed'), { inFlight: false, owner: false, done: true }],
      [at('active', 'needs_decision'), { inFlight: false, owner: true, done: false }],
      [at('active', 'quota'), { inFlight: false, owner: false, done: false }],
      [at('active', 'stopped'), { inFlight: false, owner: false, done: false }],
      [at('active', null, 5), { inFlight: true, owner: false, done: false }],
      [at('active'), { inFlight: true, owner: false, done: false }],
      [at('queued'), { inFlight: false, owner: false, done: false }],
      [at('planned'), { inFlight: false, owner: false, done: false }],
    ];
    expect(new Set(cases.map(([s]) => s.kind)).size).toBe(9);
    for (const [status, want] of cases) {
      expect({ inFlight: isInFlight(status), owner: needsOwner(status), done: isDone(status) }, status.kind).toEqual(want);
    }
  });
});

describe('slice-waves', () => {
  const node = (id: string, ...deps: string[]) => ({ id, deps });
  const chain = (length: number) => Array.from({ length }, (_, at) => (at === 0 ? node('s0') : node(`s${at}`, `s${at - 1}`)));
  const diamond = [node('a'), node('b', 'a'), node('c', 'a'), node('d', 'b', 'c')];

  describe('computeSliceWaves', () => {
    it('gives zeros for no slices', () => {
      expect(computeSliceWaves([])).toEqual({
        wavesById: new Map(), waveCounts: [], sliceCount: 0, waves: 0, maxParallel: 0, isSerialChain: false, unresolvedIds: [],
      });
    });

    it('places a diamond in three waves, two wide', () => {
      expect(computeSliceWaves(diamond)).toMatchObject({
        wavesById: new Map([['a', 1], ['b', 2], ['c', 2], ['d', 3]]),
        waveCounts: [1, 2, 1], sliceCount: 4, waves: 3, maxParallel: 2, isSerialChain: false, unresolvedIds: [],
      });
    });

    it('calls a chain serial from four slices', () => {
      expect(computeSliceWaves(chain(3))).toMatchObject({ waves: 3, isSerialChain: false });
      expect(computeSliceWaves(chain(4))).toMatchObject({ waves: 4, maxParallel: 1, isSerialChain: true });
    });

    it('does not let a dependency outside the set place a slice', () => {
      expect(computeSliceWaves([node('a', 'elsewhere'), node('b', 'a', 'elsewhere')]).wavesById).toEqual(new Map([['a', 1], ['b', 2]]));
    });

    it('reports slices on or behind a cycle as unresolved and places the rest', () => {
      const result = computeSliceWaves([node('root'), node('x', 'y'), node('y', 'x'), node('after', 'y'), node('self', 'self')]);
      expect(result.unresolvedIds).toEqual(['x', 'y', 'after', 'self']);
      expect(result).toMatchObject({ wavesById: new Map([['root', 1]]), sliceCount: 5, waves: 1 });
    });

    it('does not depend on input order', () => {
      const forward = computeSliceWaves(diamond);
      const backward = computeSliceWaves([...diamond].reverse());
      expect(backward.wavesById).toEqual(forward.wavesById);
      expect(backward.waveCounts).toEqual(forward.waveCounts);
    });
  });
});

describe('inbox-policy', () => {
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
});

describe('event-policy', () => {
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
});
