import type { InboxHead, RpcInput } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { systemViews } from '../ws/system-views';
import { controlStore, fakeEngines, fakeTools } from './fixture';
import { HostInbox, type InboxAlert } from './host-inbox';
import { globalInbox } from './inbox-head';
import type { SustainedLoad } from './pressure';
import { SubscriptionService } from './subscriptions';

const NOW = 10_000;

function host() {
  const clock = { now: NOW };
  const store = controlStore(clock);
  const state = { update: null as string | null, load: null as SustainedLoad | null | undefined };
  const make = () => new HostInbox({ store, now: () => clock.now, updateAvailable: () => state.update, sustainedLoad: () => state.load });
  return { clock, store, state, make, inbox: make() };
}

function signIn(store: GlobalStore, signedIn: boolean): void {
  if (!store.subscriptions.get('claude')) store.subscriptions.save(store.subscriptions.builtIn('claude')!);
  store.subscriptions.replaceQuotaWindows('claude', [], NOW, signedIn);
}

/** A tool server that passed its test, with its OAuth sign-in as `oauth` says. */
function toolServer(store: GlobalStore, oauth: { status: 'connected' | 'auth_required'; lastError: string | null }): void {
  store.mcpServers.save({
    id: 'docs', name: 'Docs', slug: 'docs', transport: 'http', url: 'https://x.test/mcp', authMode: 'oauth', command: null, args: [], defaultScope: 'all_agents', entries: [],
  });
  store.mcpServers.recordTest('docs', { status: 'connected', toolCount: 1, toolNames: ['search'], httpKind: 'http', error: null });
  store.mcpServers.saveOauth('docs', {
    ...oauth, issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: null,
    clientRegistration: null, redirectUri: null, scope: null, grantedAt: null, obtainedAt: null, expiresAt: null,
  }, []);
}

/** A signed-in subscription that then lapsed, a registry that fails its test, and `p-a`'s preview crashed. */
function breakThings(store: GlobalStore): void {
  signIn(store, true);
  signIn(store, false);
  store.integrations.save({ id: 'reg', integrationKey: 'docker-registry', label: 'GHCR', config: { registry: 'ghcr.io', username: 'me' } });
  store.integrations.recordTest('reg', { status: 'error', error: 'denied' });
  store.previews.save({ projectId: 'p-a', state: 'failed', url: null, pinned: false, config: null, lastActiveAt: 900 });
}

const sent = (alerts: readonly InboxAlert[]) => alerts.map(({ projectId, item }) => `${projectId ?? 'host'}:${item.kind}:${item.alertKey}`);
const listed = (inbox: HostInbox) => inbox.view().items.map(({ item }) => item.kind).sort();
const refOf = (inbox: HostInbox, kind: string) => {
  const { entityId, occurrence } = inbox.view().items.find(({ item }) => item.kind === kind)!.item;
  return { kind, entityId, occurrence };
};

test('each broken thing is one item, sent once across restarts, gone once it recovers; a crashed preview counts in its project', () => {
  const { store, state, make, inbox } = host();
  // never signed in to is not broken
  toolServer(store, { status: 'auth_required', lastError: null });
  expect(inbox.sweep()).toEqual([]);
  breakThings(store);
  toolServer(store, { status: 'auth_required', lastError: 'Sign in again: the server revoked this sign-in' });
  state.update = 'v9';
  state.load = { level: 'saturated', since: 5_000, title: 'High host load', body: 'CPU 95%' };

  expect(sent(inbox.sweep()).sort()).toEqual([
    'host:connection:highSignIn', 'host:connection:highSignIn', 'host:high_load:normalHighLoad', 'host:host_update:normalHostUpdate', 'host:sign_in:highSignIn', 'p-a:preview_down:highPreviewDown',
  ]);
  expect(inbox.view().items.map(({ item }) => item.entityId)).toEqual(expect.arrayContaining(['mcp:docs', 'registry:reg']));
  expect(inbox.sweep()).toEqual([]);
  // a restart knows neither the update nor the load yet: neither is sent again once it does
  const { load } = state;
  state.update = null;
  state.load = undefined;
  const restarted = make();
  expect(restarted.sweep()).toEqual([]);
  expect(restarted.loadEpisode()).toEqual({ level: 'saturated', since: 5_000 });
  state.update = 'v9';
  state.load = load;
  expect(restarted.sweep()).toEqual([]);

  const view = systemViews(store, () => 'cold', undefined, undefined, () => NOW, restarted)('globalInbox') as { value: ReturnType<typeof globalInbox> };
  expect(view.value.host?.items.map(({ projectId, item }) => [projectId, item.priority, item.canDismiss])).toContainEqual(['p-a', 'high', false]);
  expect(view.value.projects).toEqual([{ projectId: 'p-a', syncedAt: null, stale: false, counts: { high: 1 }, items: [] }]);

  signIn(store, true);
  store.integrations.recordTest('reg', { status: 'connected', error: null });
  toolServer(store, { status: 'connected', lastError: null });
  state.load = null;
  state.update = null;
  expect(restarted.sweep()).toEqual([]);
  expect(restarted.loadEpisode()).toBeNull();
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

test('triage holds for the listed version only, refuses Done on a blocker, and a snooze sends again when it runs out', () => {
  const { clock, store, state, inbox } = host();
  breakThings(store);
  state.update = 'v9';
  inbox.sweep();
  const preview = refOf(inbox, 'preview_down');
  const update = refOf(inbox, 'host_update');
  const triage = (input: RpcInput<'global.inbox.triage'>) => () => inbox.triage(input);

  expect(triage({ op: 'archive', ...preview })).toThrow('still stops work');
  expect(triage({ op: 'archive', ...update, occurrence: 'v8' })).toThrow('no longer there');
  expect(triage({ op: 'archive', kind: 'question', entityId: '1', occurrence: '1' })).toThrow('no longer there');
  expect(triage({ op: 'snooze', ...preview, until: NOW })).toThrow('within the next year');

  inbox.triage({ op: 'archive', ...update });
  inbox.triage({ op: 'snooze', ...preview, until: NOW + 1_000 });
  expect(inbox.view()).toMatchObject({
    snoozed: [{ projectId: 'p-a', item: { kind: 'preview_down' }, until: NOW + 1_000 }],
    done: [{ item: { kind: 'host_update' }, at: NOW }],
  });
  expect(globalInbox(store.inboxHead, NOW, inbox.view()).projects).toEqual([]);
  expect(inbox.earliestSnooze(NOW)).toBe(NOW + 1_000);
  expect(inbox.sweep()).toEqual([]);

  clock.now = NOW + 1_000;
  expect(sent(inbox.sweep())).toEqual(['p-a:preview_down:highPreviewDown']);
  expect(inbox.sweep()).toEqual([]);
  inbox.triage({ op: 'unarchive', ...update });
  expect(listed(inbox)).toContain('host_update');
  expect(inbox.sweep()).toEqual([]);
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
