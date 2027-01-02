import { viewPatch, type InboxHead, type RpcInput, type ServerToEngine } from '@relay-v3/contract';
import { openGlobalStore, type GlobalStore } from '@relay-v3/storage';
import { expect, test, afterEach, vi, describe } from 'vitest';
import { systemViews } from '../../src/ws/system-views';
import { controlStore, fakeEngines, fakeTools } from './fixture';
import { HOST_INBOX_TABLES, HostInbox, type InboxAlert } from '../../src/control/host-inbox';
import { globalInbox } from '../../src/control/inbox-head';
import { SubscriptionService } from '../../src/control/subscriptions';
import { previewHost } from '../previews/fixture';
import type { EngineState } from '../../src/supervisor/lifecycle';
import { Handoffs } from '../../src/supervisor/handoffs';
import { TriggerWake } from '../../src/control/trigger-wake';

describe('host-inbox', () => {
  const NOW = 10_000;

  function host() {
    const clock = { now: NOW };
    const store = controlStore(clock);
    const make = () => new HostInbox({ store, now: () => clock.now });
    return { clock, store, make, inbox: make() };
  }

  function signIn(store: GlobalStore, signedIn: boolean): void {
    if (!store.subscriptions.get('claude')) store.subscriptions.save(store.subscriptions.builtIn('claude')!);
    store.subscriptions.replaceQuotaWindows('claude', [], NOW, signedIn);
  }

  /** A signed-in subscription that then lapsed, and `p-a`'s preview crashed. */
  function breakThings(store: GlobalStore): void {
    signIn(store, true);
    signIn(store, false);
    store.previews.save({ projectId: 'p-a', state: 'failed', url: null, pinned: false, config: null, lastActiveAt: 900 });
  }

  const sent = (alerts: readonly InboxAlert[]) => alerts.map(({ projectId, item }) => `${projectId ?? 'host'}:${item.kind}:${item.alertKey}`);
  const listed = (inbox: HostInbox) => inbox.view().items.map(({ item }) => item.kind).sort();
  const refOf = (inbox: HostInbox, kind: string) => {
    const { entityId, occurrence } = inbox.view().items.find(({ item }) => item.kind === kind)!.item;
    return { kind, entityId, occurrence };
  };

  test('each broken thing is one item, sent once across restarts, gone once it recovers; a crashed preview counts in its project', () => {
    const { store, make, inbox } = host();
    // a broken connection or registry is shown in Connections, not here
    store.integrations.save({ id: 'reg', integrationKey: 'docker-registry', label: 'GHCR', config: { registry: 'ghcr.io', username: 'me' } });
    store.integrations.recordTest('reg', { status: 'error', error: 'denied' });
    expect(inbox.sweep()).toEqual([]);
    breakThings(store);

    expect(sent(inbox.sweep()).sort()).toEqual(['host:sign_in:highSignIn', 'p-a:preview_down:highPreviewDown']);
    expect(inbox.sweep()).toEqual([]);
    const restarted = make();
    expect(restarted.sweep()).toEqual([]);

    const view = systemViews(store, () => 'cold', undefined, undefined, () => NOW, restarted)('globalInbox') as { value: ReturnType<typeof globalInbox> };
    expect(view.value.host?.items.find(({ item }) => item.kind === 'preview_down')).toMatchObject({
      projectId: 'p-a',
      item: {
        priority: 'high', canDismiss: false,
        actions: [{ verb: 'restart_preview', label: 'Restart preview' }, { verb: 'open', label: 'Open preview' }],
      },
    });
    expect(view.value.projects).toEqual([{ projectId: 'p-a', syncedAt: null, stale: false, counts: { high: 1 }, items: [] }]);

    signIn(store, true);
    expect(restarted.sweep()).toEqual([]);
    expect(listed(restarted)).toEqual(['preview_down']);
    // lost again later is a new alert
    signIn(store, false);
    expect(sent(restarted.sweep())).toEqual(['host:sign_in:highSignIn']);
  });

  test('signing out on purpose is not an expired sign-in', async () => {
    const { store, inbox } = host();
    signIn(store, true);
    const service = new SubscriptionService(store, fakeEngines([]), fakeTools(), () => NOW);
    await service.signIn({ op: 'logout', id: 'claude' });
    expect(inbox.sweep()).toEqual([]);
    expect(listed(inbox)).toEqual([]);
  });

  test('a snooze holds for the listed version only, sends again when it runs out or is lifted, and nothing is put away', () => {
    const { clock, store, inbox } = host();
    breakThings(store);
    inbox.sweep();
    expect(refOf(inbox, 'preview_down').occurrence).toBe('900'); // pre-upgrade failure
    const row = store.previews.get('p-a')!;
    const crash = () => {
      store.previews.save({ ...row, state: 'running' });
      store.previews.save(row, { occurredAt: NOW, detail: 'web failed' });
      return refOf(inbox, 'preview_down');
    };
    const first = crash();
    inbox.triage({ op: 'snooze', ...first, until: NOW + 1_000 });
    const preview = crash();
    expect(preview.occurrence).toBe(String(store.previews.failed()[0]!.failureOccurrence));
    expect(inbox.view().snoozed).toEqual([]);
    expect(sent(inbox.sweep())).toEqual(['p-a:preview_down:highPreviewDown']);
    const triage = (input: RpcInput<'global.inbox.triage'>) => () => inbox.triage(input);

    expect(triage({ op: 'snooze', ...first, until: NOW + 1 })).toThrow('no longer there');
    expect(triage({ op: 'snooze', ...preview, until: NOW })).toThrow('within the next year');

    inbox.triage({ op: 'snooze', ...preview, until: NOW + 1_000 });
    expect(inbox.view()).toMatchObject({ snoozed: [{ projectId: 'p-a', item: { kind: 'preview_down' }, until: NOW + 1_000 }] });
    expect(globalInbox(store.inboxHead, NOW, inbox.view()).projects).toEqual([]);
    expect(inbox.earliestSnooze(NOW)).toBe(NOW + 1_000);
    expect(inbox.sweep()).toEqual([]);

    clock.now = NOW + 1_000;
    expect(sent(inbox.sweep())).toEqual(['p-a:preview_down:highPreviewDown']);
    expect(inbox.sweep()).toEqual([]);
    inbox.triage({ op: 'snooze', ...preview, until: NOW + 5_000 });
    inbox.triage({ op: 'unsnooze', ...preview });
    expect(listed(inbox)).toEqual(['preview_down', 'sign_in']);

    // resolved: gone, with no history left behind
    signIn(store, true);
    store.previews.save({ projectId: 'p-a', state: 'stopped', url: null, pinned: false, config: null, lastActiveAt: 900 });
    inbox.sweep();
    expect(inbox.view()).toEqual({ items: [], snoozed: [] });
  });

  const question = (entityId: string, over: Partial<InboxHead['items'][number]> = {}): InboxHead['items'][number] => ({
    kind: 'question', entityId, occurrence: '1', title: `Q${entityId}`, subtitle: 'Lead', occurredAt: Number(entityId),
    readAt: null, snoozedUntil: null, priority: 'high', badge: 'Question', canDismiss: false, canSnooze: true, alertKey: 'highQuestion',
    actions: [{ verb: 'open', label: 'Show in chat' }], ...over,
  });
  const headOf = (...items: InboxHead['items']): InboxHead => ({ items, counts: { high: 0 } });

  test('a reported head sends only what is new since the stored one, and a woken snooze once whether or not the engine reports it', () => {
    const { clock, store, make, inbox } = host();
    const titles = (alerts: readonly InboxAlert[]) => alerts.map((alert) => alert.item.title);
    // the first head a project ever reports is the starting point
    expect(inbox.receiveHead('p-a', headOf(question('1')))).toEqual([]);
    const next = headOf(question('1'), question('2'), question('3', { snoozedUntil: NOW + 1_000 }), question('4', { readAt: 5 }));
    expect(titles(inbox.receiveHead('p-a', next))).toEqual(['Q2']);
    expect(make().receiveHead('p-a', next)).toEqual([]);

    clock.now = NOW + 1_000;
    expect(globalInbox(store.inboxHead, clock.now).projects[0]?.counts.high).toBe(1);
    expect(titles(inbox.sweep())).toEqual(['Q3']);
    expect(make().sweep()).toEqual([]);
    expect(inbox.receiveHead('p-a', headOf(question('1'), question('3')))).toEqual([]);

    // snoozed again and reported awake before the server's timer ran: sent once, from the stored time
    inbox.receiveHead('p-a', headOf(question('3', { snoozedUntil: NOW + 2_000 })));
    clock.now = NOW + 2_000;
    expect(titles(inbox.receiveHead('p-a', headOf(question('3'))))).toEqual(['Q3']);
    expect(inbox.sweep()).toEqual([]);
  });

  test('an item put away and restored is not sent again, even across a restart, while its next version is', () => {
    const { make, inbox } = host();
    const failed = (occurrence: string) => question('1', { kind: 'run', occurrence, canDismiss: true, alertKey: 'highFailedRun' });
    inbox.receiveHead('p-a', headOf());
    expect(inbox.receiveHead('p-a', headOf(failed('1')))).toHaveLength(1);
    inbox.receiveHead('p-a', headOf());
    const restarted = make();
    expect(restarted.sweep()).toEqual([]);
    expect(restarted.receiveHead('p-a', headOf(failed('1')))).toEqual([]);
    expect(restarted.receiveHead('p-a', headOf(failed('2')))).toHaveLength(1);
  });

  test('a machine asking to join is a High item with its check code, sent once and gone once decided', () => {
    const { store, clock } = host();
    let waiting = [{ requestId: 'r1', name: 'box', checkCode: 'ABC234', requestedAt: 5, expiresAt: 600_000 }];
    const inbox = new HostInbox({ store, now: () => clock.now, joinRequests: () => waiting });

    expect(sent(inbox.sweep())).toEqual(['host:worker_join:highApproval']);
    expect(inbox.sweep()).toEqual([]);
    const { item } = inbox.view().items[0]!;
    expect(item).toMatchObject({ priority: 'high', canDismiss: false, actions: [{ verb: 'approve', label: 'Approve worker' }, { verb: 'deny', label: 'Deny' }] });
    expect(item.subtitle).toContain('ABC234');

    breakThings(store);
    store.previews.save({ ...store.previews.get('p-a')!, projectId: 'p-b' });
    for (const kind of ['sign_in', 'preview_down']) {
      inbox.triage({ op: 'snooze', ...refOf(inbox, kind), until: NOW + 100 });
    }
    const first = inbox.page('p-a', { limit: 1 });
    expect(first).toMatchObject({
      counts: { open: 1, snoozed: 2 }, items: [{ item }], next: null,
      snoozed: [{ item: { kind: 'sign_in' } }],
    });
    const second = inbox.page('p-a', { limit: 1, snoozedAfter: first.snoozedNext! });
    expect(second).toMatchObject({ counts: first.counts, snoozed: [{ projectId: 'p-a', item: { kind: 'preview_down' } }], snoozedNext: null });
    waiting = [];
    expect(inbox.page('p-a').items).toEqual([]);
    expect(inbox.page('p-b').items.map(entry => entry.projectId)).toEqual(['p-b']);
    store.previews.save({ ...store.previews.get('p-b')!, state: 'stopped' });
    expect(inbox.view().items).toEqual([]);
  });

  test('GitHub pull-request alerts reach the Inbox live as they change, name the failing check or comment, dismiss and undo by version, never snooze, and clear once fixed or closed', () => {
    const clock = { now: NOW };
    const { conn, store } = openGlobalStore(':memory:', () => clock.now);
    store.projects.add({ id: 'p-a', name: 'A', path: '/projects/a', position: 0 });
    const inbox = new HostInbox({ store, now: () => clock.now });
    // as the server runs it: a write to a host Inbox table asks for one sweep after it, with no other prompt
    let asked = false;
    conn.onChange(({ table }) => {
      asked ||= HOST_INBOX_TABLES.has(table);
    });
    const live = () => {
      const swept: InboxAlert[] = [];
      while (asked) {
        asked = false;
        swept.push(...inbox.sweep());
      }
      return sent(swept);
    };
    const pull = { repo: 'o/r', prNumber: 7, prKind: 'slice', localId: 's', title: 'Add login', url: 'https://github.com/o/r/pull/7', branch: 'relay/s' } as const;
    const failedChecks = [{ name: 'lint', url: 'https://github.com/o/r/actions/runs/42/job/9',
      annotations: [{ path: 'login.ts', line: 12, level: 'FAILURE', message: 'Unexpected identifier' }] }];
    const groups = [{ kind: 'thread', threadId: 't', path: 'login.ts', startLine: 10, line: 12, outdated: true }];
    const messages = [
      { id: 'c1', g: 0, at: '1', author: { login: 'old', role: 'team' }, body: 'Earlier' },
      { id: 'c2', g: 0, at: '2', author: { login: 'ana', role: 'outsider' }, body: 'Please  rename\nthis' },
    ];
    const detail = { failedChecks, groups, items: messages, focusId: 'c2', title: pull.title };
    const seen = (ci: string | null, review: string | null, conflict: string | null) => ({
      headSha: 'h', ci, review, conflict, nextAt: 1,
      summary: { v: 1, prUrl: pull.url, conflictCertain: false, conflicting: conflict !== null, state: 'OPEN', detail },
    });
    store.githubPulls.syncProjectPulls('p-a', [pull]);
    clock.now = NOW + 5;
    store.githubPulls.recordObservation('p-a', 7, seen('h1|lint#1', 'c2@', 'h1'));

    expect(live().sort()).toEqual(['p-a:github_ci:highGithubCi', 'p-a:github_conflict:highGithubConflict', 'p-a:github_review:highGithubReview'].sort());
    clock.now = NOW + 60_000;
    const host = inbox.view();
    const patch = { type: 'view.patch', subId: 'home', rev: 1, view: { name: 'globalInbox', value: { projects: [], host } } };
    expect(viewPatch.parse(JSON.parse(JSON.stringify(patch)))).toEqual(patch);
    expect(Object.fromEntries(host.items.map(({ item, evidence }) => [item.kind, evidence]))).toEqual({
      github_ci: { kind: 'github_ci', failedChecks },
      github_review: { kind: 'github_review', groups, items: messages, focusId: 'c2' },
      github_conflict: { kind: 'github_conflict', conflictCertain: false },
    });
    const items = host.items.map(({ item }) => item);
    // Each alert keeps the time its fingerprint first appeared.
    expect(items.map(({ kind, subtitle, occurredAt, canDismiss, canSnooze, actions }) => ({ kind, subtitle, occurredAt, canDismiss, canSnooze, actions })).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { kind: 'github_ci', subtitle: 'lint · Add login', occurredAt: NOW + 5, canDismiss: true, canSnooze: false, actions: [{ verb: 'open', label: 'Fix' }] },
      // GitHub names no conflicting files, so the copy never does
      { kind: 'github_conflict', subtitle: 'Add login', occurredAt: NOW + 5, canDismiss: true, canSnooze: false, actions: [{ verb: 'open', label: 'Fix' }] },
      { kind: 'github_review', subtitle: 'ana: “Please rename this” · Add login', occurredAt: NOW + 5, canDismiss: true, canSnooze: false, actions: [{ verb: 'open', label: 'Open' }] },
    ]);
    expect(items.find(({ kind }) => kind === 'github_conflict')!.title).toBe('Pull request #7 has a merge conflict');
    // Home counts it under its sleeping project, read from the server's own table
    const view = systemViews(store, () => 'cold', undefined, undefined, () => clock.now, inbox)('globalInbox') as { value: ReturnType<typeof globalInbox> };
    expect(view.value.projects).toMatchObject([{ projectId: 'p-a', counts: { high: 3 } }]);
    expect(view.value.host?.items.every(({ projectId }) => projectId === 'p-a')).toBe(true);

    store.projects.add({ id: 'p-b', name: 'B', path: '/projects/b', position: 1 });
    store.githubPulls.syncProjectPulls('p-b', [pull]);
    store.githubPulls.recordObservation('p-b', 7, seen('other', null, null));
    const first = inbox.page('p-a', { limit: 1 });
    expect(first).toMatchObject({
      counts: { open: 3, snoozed: 0 },
      items: [{ projectId: 'p-a', url: pull.url, prNumber: 7, fingerprint: 'h1|lint#1', item: items[0] }],
    });
    store.githubPulls.resolve('p-b', 7);
    const ci = refOf(inbox, 'github_ci');
    expect(() => inbox.triage({ op: 'snooze', ...ci, until: NOW + 1 } as RpcInput<'global.inbox.triage'>)).toThrow('cannot be snoozed');
    inbox.triage({ op: 'dismiss', ...ci, kind: 'github_ci' });
    expect(listed(inbox)).toEqual(['github_conflict', 'github_review']);
    store.githubPulls.recordObservation('p-a', 7, seen('h1|lint#1', 'c2@', 'h1'));
    expect(inbox.view().items.map(({ item }) => item)).toEqual(items.slice(1));
    const second = inbox.page('p-a', { limit: 1, after: first.next! });
    expect(second).toMatchObject({ counts: { open: 2 }, items: [{ item: items[1] }] });
    expect(inbox.page('p-a', { limit: 1, after: second.next! })).toMatchObject({
      counts: { open: 2 }, items: [{ item: items[2] }], next: null,
    });
    expect(() => inbox.triage({ op: 'dismiss', ...ci, kind: 'github_ci' })).toThrow('no longer there');
    inbox.triage({ op: 'undismiss', ...ci, kind: 'github_ci' });
    expect(listed(inbox)).toEqual(['github_ci', 'github_conflict', 'github_review']);
    expect(live()).toEqual([]);

    // dismissed, then a new failure comes back on its own; a check that found nothing new sends nothing
    inbox.triage({ op: 'dismiss', ...ci, kind: 'github_ci' });
    store.githubPulls.recordObservation('p-a', 7, seen('h2|lint#2', 'c2@', 'h1'));
    expect(live()).toEqual(['p-a:github_ci:highGithubCi']);
    store.githubPulls.recordObservation('p-a', 7, seen('h2|lint#2', 'c2@', 'h1'));
    expect(live()).toEqual([]);

    expect(() => inbox.triage({ op: 'dismiss', ...ci, kind: 'github_ci' })).toThrow('no longer there');
    expect(() => inbox.triage({ op: 'undismiss', ...ci, kind: 'github_ci' })).toThrow('no longer there');
    expect(asked).toBe(false);
    const current = refOf(inbox, 'github_ci');
    expect(current.occurrence).toBe('h2|lint#2');
    expect(() => inbox.triage({ op: 'dismiss', ...current, kind: 'github_ci', entityId: 'p-a#07' })).toThrow('no longer there');
    inbox.triage({ op: 'dismiss', ...current, kind: 'github_ci' });
    expect(() => inbox.triage({ op: 'undismiss', ...ci, kind: 'github_ci' })).toThrow('no longer there');
    expect(listed(inbox)).toEqual(['github_conflict', 'github_review']);

    const damaged = seen('h3', 'c2@', null);
    const unsafe = { ...failedChecks[0], url: 'https://github.com/other/r/actions/runs/42' };
    store.githubPulls.recordObservation('p-a', 7, { ...damaged, summary: { ...damaged.summary, detail: { ...detail, failedChecks: [unsafe] } } });
    const fallback = inbox.view().items.find(({ item }) => item.kind === 'github_ci');
    expect(fallback?.url).toBe(pull.url);
    expect(fallback?.evidence).toBeUndefined();

    // checks pass and the conflict is resolved: those clear
    store.githubPulls.recordObservation('p-a', 7, seen(null, 'c2@', null));
    expect(listed(inbox)).toEqual(['github_review']);
    // closed or merged: nothing left to do, so nothing is listed
    store.githubPulls.resolve('p-a', 7);
    expect(inbox.view()).toEqual({ items: [], snoozed: [] });
  });
});

describe('trigger-wake', () => {
  const NOW = 1_000_000;

  /** Engines whose states are set by hand; a wake makes the project active, or fails when `wakeFails`. */
  function engines(states: Record<string, EngineState>, wakeFails = false) {
    const sent: [string, ServerToEngine][] = [];
    const wake = vi.fn(async (projectId: string) => {
      if (wakeFails) throw new Error('cannot start');
      states[projectId] = 'active';
    });
    const state = (id: string) => states[id] ?? 'cold';
    return {
      sent, wake, state,
      wakeDue: async ({ projectId }: { projectId: string }) => {
        if (state(projectId) !== 'cold') return false;
        await wake(projectId);
        return true;
      },
      send: (projectId: string, message: ServerToEngine) => sent.push([projectId, message]) > 0,
    };
  }

  const wakeOf = (fake: ReturnType<typeof engines>, store = controlStore({ now: NOW })) =>
    new TriggerWake({ engines: fake, exists: (id) => store.projects.get(id) !== undefined, now: () => NOW, persistence: store.triggerHints });

  test('a cold project whose schedule is due is woken once per hint, and one not yet due or already running is not', async () => {
    const fake = engines({ 'p-run': 'active' });
    const store = controlStore({ now: NOW });
    store.projects.add({ id: 'p-run', name: 'Running', path: '/projects/run', position: 2 });
    const wakeUp = wakeOf(fake, store);
    wakeUp.hint('p-a', { nextScheduleAt: NOW, hasPreviewTrigger: false });
    wakeUp.hint('p-b', { nextScheduleAt: NOW + 1, hasPreviewTrigger: false });
    wakeUp.hint('p-run', { nextScheduleAt: NOW - 5, hasPreviewTrigger: false });

    expect(await wakeUp.sweep()).toEqual(['p-a']);
    expect(await wakeUp.sweep()).toEqual([]);
    expect(fake.wake.mock.calls).toEqual([['p-a']]);
  });

  test('a project that cannot start keeps its schedule for retry; a removed project is forgotten', async () => {
    const store = controlStore({ now: 1 });
    const states: Record<string, EngineState> = {};
    const fake = engines(states, true);
    const wakeUp = wakeOf(fake, store);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    wakeUp.hint('p-a', { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });
    wakeUp.hint('p-gone', { nextScheduleAt: NOW - 1, hasPreviewTrigger: true });

    expect(await wakeUp.sweep()).toEqual([]);
    expect(await wakeUp.sweep()).toEqual([]);
    expect(fake.wake.mock.calls).toEqual([['p-a'], ['p-a']]);
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
    expect(store.triggerHints.list().get('p-a')).toEqual({ nextScheduleAt: NOW - 1, hasPreviewTrigger: false });

    // `p-gone` was never registered: a failed preview of it wakes nothing
    wakeUp.unhealthy('p-gone', 'web failed');
    expect(fake.wake).toHaveBeenCalledTimes(2);
  });

  test('a hint the engine sends while its wake is under way is kept, not cleared by the wake that finished', async () => {
    const store = controlStore({ now: 1 });
    const states: Record<string, EngineState> = {};
    const fake = engines(states);
    const wakeUp = wakeOf(fake, store);
    fake.wake.mockImplementationOnce(async (projectId: string) => {
      states[projectId] = 'active';
      wakeUp.hint(projectId, { nextScheduleAt: NOW + 60_000, hasPreviewTrigger: true });
    });
    wakeUp.hint('p-a', { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });

    expect(await wakeUp.sweep()).toEqual(['p-a']);
    expect(store.triggerHints.list()).toEqual(new Map([['p-a', { nextScheduleAt: NOW + 60_000, hasPreviewTrigger: true }]]));
  });

  test('a crash only nudges cold subscribers or projects whose last schedule is uncertain', async () => {
    const fake = engines({ 'p-a': 'active' });
    const store = controlStore({ now: NOW });
    const wakeUp = wakeOf(fake, store);
    wakeUp.unhealthy('p-a', 'web failed');

    wakeUp.hint('p-b', { nextScheduleAt: null, hasPreviewTrigger: false });
    wakeUp.unhealthy('p-b', 'web failed');
    expect(fake.wake).not.toHaveBeenCalled();

    wakeUp.hint('p-b', { nextScheduleAt: null, hasPreviewTrigger: true });
    wakeUp.unhealthy('p-b', 'web failed');
    await fake.wake.mock.results[0]!.value;
    expect(fake.wake.mock.calls).toEqual([['p-b']]);
    expect(fake.sent).toEqual([]);
  });

  test('restart pages tied schedules and old crashes past running engines without clearing either on wake', async () => {
    const store = controlStore({ now: NOW });
    const before = wakeOf(engines({}), store);
    before.hint('p-b', { nextScheduleAt: NOW + 10, hasPreviewTrigger: true });
    const ids = Array.from({ length: 70 }, (_, i) => `due-${i}`);
    for (const [i, id] of ids.entries()) {
      store.projects.add({ id, name: id, path: `/projects/${id}`, position: i + 2 });
      if (i % 2) store.triggerHints.starting(id, NOW - 1);
      else before.hint(id, { nextScheduleAt: NOW - 1, hasPreviewTrigger: false });
    }
    const fake = engines({});
    const after = wakeOf(fake, store);
    const first = after.sweep();
    expect(after.sweep()).toBe(first);
    expect(await first).toEqual(ids.slice(0, 32));
    expect(await after.sweep()).toEqual(ids.slice(32, 64));
    expect(await after.sweep()).toEqual(ids.slice(64));
    expect(await after.sweep()).toEqual([]);
    expect(store.triggerHints.get('due-0')?.nextScheduleAt).toBe(NOW - 1);
    expect(store.triggerHints.get('due-1')?.generation).toEqual(expect.any(Number));

    const restarted = engines({});
    const wake = wakeOf(restarted, store);
    wake.unhealthy('p-b', 'web failed');
    wake.unhealthy('due-1', 'web failed');
    expect(restarted.wake.mock.calls).toEqual([['p-b'], ['due-1']]);
  });

  let host: Awaited<ReturnType<typeof previewHost>> | undefined;
  afterEach(async () => {
    await host?.close();
    host = undefined;
  });

  test('a preview turning failed is reported once, by the active check or a start that fails, and not again while it stays failed', async () => {
    const fake = engines({ 'p-a': 'active' });
    host = await previewHost((projectId, detail) => wake.unhealthy(projectId, detail));
    const { manager, store, sidecar, clock } = host;
    const wake = wakeOf(fake, store);
    await manager.control('p-a', { action: 'start' });
    await manager.checkActive();
    expect(fake.sent).toEqual([]);

    sidecar.failing.add('p-a');
    await Promise.all([manager.checkActive(), manager.checkActive()]);
    expect(store.previews.get('p-a')).toMatchObject({ state: 'failed' });

    await manager.checkActive();
    await manager.status('p-a');
    expect(fake.sent).toEqual([]);

    // Lose the first ACK and replay the same occurrence.
    const sequence = store.previews.failed()[0]!.failureOccurrence;
    const handoffs = new Handoffs({ pending: store.pendingHandoffs, engines: fake, diagnose: vi.fn() });
    const page = ['p-a', { type: 'handoff.previews', failures: [{ sequence, occurredAt: clock.now, detail: 'web failed' }] }];
    await handoffs.sweep();
    expect(fake.sent[0]).toEqual(page);
    clock.now += 30_000;
    await handoffs.sweep();
    expect(fake.sent[1]).toEqual(page);
    handoffs.receiveHandoff('p-a', { type: 'handoff.previewsAck', through: sequence });
    clock.now += 60_000;
    await handoffs.sweep();
    expect(fake.sent).toHaveLength(2);
  });
});
