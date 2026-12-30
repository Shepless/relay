import type { InboxHead, RpcInput } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { systemViews } from '../ws/system-views';
import { controlStore, fakeEngines, fakeTools } from './fixture';
import { HostInbox, type InboxAlert } from './host-inbox';
import { globalInbox } from './inbox-head';
import { SubscriptionService } from './subscriptions';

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
  expect(view.value.host?.items.map(({ projectId, item }) => [projectId, item.priority, item.canDismiss])).toContainEqual(['p-a', 'high', false]);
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
  const preview = refOf(inbox, 'preview_down');
  const triage = (input: RpcInput<'global.inbox.triage'>) => () => inbox.triage(input);

  expect(triage({ op: 'snooze', ...preview, occurrence: 'old', until: NOW + 1 })).toThrow('no longer there');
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
  actions: [{ verb: 'answer', label: 'Answer' }], ...over,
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
  expect(item).toMatchObject({ priority: 'high', canDismiss: false, actions: [{ verb: 'approve' }, { verb: 'deny' }] });
  expect(item.subtitle).toContain('ABC234');

  waiting = [];
  expect(inbox.view().items).toEqual([]);
});

test('GitHub pull-request alerts list for their project, dismiss and undo by version, resurface on a new fingerprint and never snooze', () => {
  const { store, inbox } = host();
  const pull = { repo: 'o/r', prNumber: 7, prKind: 'slice', localId: 's', title: 'Add login', url: 'https://github.com/o/r/pull/7', branch: 'relay/s' } as const;
  const seen = (ci: string | null, conflict: string | null) => ({ headSha: 'h', ci, review: null, conflict, summary: {}, nextAt: 1 });
  store.githubPulls.syncProjectPulls('p-a', [pull]);
  store.githubPulls.recordObservation('p-a', 7, seen('h1|lint#1', 'h1'));

  expect(sent(inbox.sweep()).sort()).toEqual(['p-a:github_ci:highGithubCi', 'p-a:github_conflict:highGithubConflict']);
  const items = inbox.view().items.map(({ item }) => item);
  expect(items.map(({ canDismiss, canSnooze }) => [canDismiss, canSnooze])).toEqual([[true, false], [true, false]]);
  // GitHub names no conflicting files, so the copy never does
  expect(items.find(({ kind }) => kind === 'github_conflict')).toMatchObject({ title: 'Pull request #7 has a merge conflict', subtitle: 'Add login' });
  const ci = refOf(inbox, 'github_ci');
  expect(() => inbox.triage({ op: 'snooze', ...ci, kind: 'sign_in', until: NOW + 1 } as never)).toThrow('no longer there');

  inbox.triage({ op: 'dismiss', ...ci, kind: 'github_ci' });
  expect(listed(inbox)).toEqual(['github_conflict']);
  expect(() => inbox.triage({ op: 'dismiss', ...ci, kind: 'github_ci' })).toThrow('no longer there');
  inbox.triage({ op: 'undismiss', ...ci, kind: 'github_ci' });
  expect(listed(inbox)).toEqual(['github_ci', 'github_conflict']);

  inbox.triage({ op: 'dismiss', ...ci, kind: 'github_ci' });
  store.githubPulls.recordObservation('p-a', 7, seen('h2|lint#2', 'h1'));
  expect(sent(inbox.sweep())).toEqual(['p-a:github_ci:highGithubCi']);

  // closed or merged: still listed as resolved, with only Open left to do
  store.githubPulls.syncProjectPulls('p-a', []);
  expect(inbox.view().items.map(({ item }) => item.subtitle)).toEqual([expect.stringContaining('Closed or merged'), expect.stringContaining('Closed or merged')]);
  expect(inbox.view().items.map(({ item }) => item.actions)).toEqual([[{ verb: 'open', label: 'Open' }], [{ verb: 'open', label: 'Open' }]]);
});
