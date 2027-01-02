import { type EngineToServer, type InboxHead, serverToEngine, type ServerToEngine, viewPatch, type ServerToast, type GlobalInbox, type RpcInput } from '@relay-v3/contract';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi, onTestFinished, describe } from 'vitest';
import { controlStore, testGovernor } from './fixture';
import { globalInbox, storeInboxHead } from '../../src/control/inbox-head';
import { EngineSupervisor, LeaseArbiter, type EngineChild } from '../../src/index';
import { GlobalStore, openGlobalStore, snoozeTimer } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Handoffs } from '../../src/supervisor/handoffs';
import { PARITY_HEADS, PARITY_HIGH, PARITY_NOW, PARITY_VIEW } from '@relay-v3/contract/testing';
import { HostInbox, type InboxAlert, HOST_INBOX_TABLES } from '../../src/control/host-inbox';
import { NotificationService } from '../../src/http/notifications';
import { systemViews } from '../../src/ws/system-views';
import { TriggerWake } from '../../src/control/trigger-wake';
import { Multiplexer } from '../../src/ws/multiplexer';
import { type EngineState } from '../../src/supervisor/lifecycle';

describe('inbox-sync', () => {
  beforeEach(() => void vi.useFakeTimers({ now: 5_000 }));
  afterEach(() => void vi.useRealTimers());

  /** A forked engine stand-in: `exit` is its process ending, `close` its channel closing, which can come before or after. */
  function fakeChild() {
    const emitter = new EventEmitter();
    const exit = (): void => void emitter.emit('exit', 1, null);
    const close = (): void => {
      Object.assign(child, { connected: false, channel: null });
      emitter.emit('disconnect');
    };
    const child = Object.assign(emitter, { connected: true, channel: {}, send: () => true, kill: () => (exit(), true), disconnect: () => close() });
    return { child: child as unknown as EngineChild, exit, close, say: (message: EngineToServer) => void emitter.emit('message', message) };
  }

  function host() {
    const store = controlStore({ now: 1_000 });
    const spawned: ReturnType<typeof fakeChild>[] = [];
    const leases = new LeaseArbiter(store, { governor: testGovernor().governor, ttlMs: 60_000, send: () => true, now: () => 1_000 });
    const supervisor = new EngineSupervisor({
      store, leases, route: () => undefined, catalog: () => [], subscriptions: () => [],
      spawn: () => {
        const engine = fakeChild();
        spawned.push(engine);
        return engine.child;
      },
    });
    const start = async () => {
      const held = supervisor.hold('p-a');
      const engine = spawned.at(-1)!;
      engine.say({ type: 'lifecycle.ready', version: '3.0.0' });
      await held;
      return engine;
    };
    return { store, supervisor, spawned, start };
  }

  const head: InboxHead = {
    items: [{
      kind: 'question', entityId: '7', occurrence: '40', title: 'Which colour?', subtitle: 'Worktree', occurredAt: 40, ordinal: 32, paired: true,
      readAt: null, snoozedUntil: null, sessionId: '00000000-0000-4000-8000-000000000001' as never, priority: 'high', badge: 'Question', canDismiss: false, canSnooze: true,
      alertKey: 'highQuestion', actions: [{ verb: 'answer', label: 'Answer' }],
    }],
    counts: { high: 1 },
  };

  test('a crash marks the head stale without restarting an engine that only waits on the owner, until the next report', async () => {
    const { store, supervisor, spawned, start } = host();
    const stale = () => store.inboxHead.listAll(Date.now())[0]?.stale;
    const engine = await start();
    engine.say({ type: 'sync.summary', summary: { title: '', active: 0, queued: 0, releaseReady: 0, updatedAt: 5_000 } });
    engine.say({ type: 'sync.inbox', head });

    engine.exit();
    engine.say({ type: 'sync.inbox', head }); // still queued when the process died
    expect(stale()).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(spawned).toHaveLength(1);

    const next = await start();
    next.say({ type: 'sync.inbox', head });
    expect(stale()).toBe(false);
    engine.say({ type: 'sync.inbox', head: { items: [], counts: { high: 0 } } });
    expect(store.inboxHead.listAll(Date.now())[0]).toMatchObject({ stale: false, counts: head.counts, items: [{ entityId: '7' }] });

    // a stop the server asked for is not a crash
    const stopped = supervisor.stop('p-a');
    next.close();
    next.exit();
    await stopped;
    expect(stale()).toBe(false);
  });

  test('a drained engine\'s final head, still queued when its exit is seen, is stored before the stop resolves', async () => {
    const { store, supervisor, start } = host();
    const engine = await start();
    engine.say({ type: 'sync.inbox', head: { items: [], counts: { high: 0 } } });

    const atStop = supervisor.stop('p-a').then(() => store.inboxHead.listAll(Date.now())[0]);
    engine.exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.state('p-a')).toBe('draining');
    engine.say({ type: 'sync.inbox', head });
    engine.close();

    expect(await atStop).toMatchObject({ stale: false, counts: head.counts, items: [{ entityId: '7' }] });
    expect(supervisor.state('p-a')).toBe('cold');
  });

});

describe('handoffs', () => {
  function fixture() {
    vi.useFakeTimers({ now: 100 });
    const dir = mkdtempSync(join(tmpdir(), 'handoffs-'));
    const { store, conn } = openGlobalStore(join(dir, 'global.db'));
    onTestFinished(() => {
      vi.useRealTimers();
      conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { dir, store, conn };
  }

  test('one stalled project and a pending pull do not block siblings, and stale replies cannot settle a new generation', async () => {
    const { dir, store } = fixture();
    const pending = store.pendingHandoffs;
    const repo = 'o/r';
    for (const id of ['a', 'b']) {
      store.projects.add({ id, name: id, path: join(dir, id), position: 0 });
      const numbers = id === 'a' ? [1, 2, 3] : [1];
      store.githubPulls.syncProjectPulls(id, numbers.map((prNumber) => ({
        repo, prNumber, prKind: 'slice', localId: String(prNumber), title: 'linked', url: 'u', branch: 'b',
      })));
      for (const n of numbers) pending.enqueuePull(id, repo, n);
    }
    const sequence = pending.enqueuePreview('a', 1, 'failed');
    const sent: [string, ServerToEngine][] = [];
    const diagnostics: string[] = [];
    let stalled = true;
    const wake = vi.fn(async (id: string) => {
      if (id === 'b' && stalled) await new Promise<void>(() => {});
    });
    const service = new Handoffs({ pending, diagnose: (reason) => diagnostics.push(reason), engines: {
      wake, send: (id, message) => {
        sent.push([id, serverToEngine.parse(message)]);
        return true;
      },
    } });
    const pull = (prNumber: number, generation = 1) => ({ type: 'handoff.pull', repo, prNumber, generation } as const);
    const first = service.sweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(4);
    expect(sent.splice(0)).toEqual(expect.arrayContaining([
      ['a', { type: 'handoff.previews', failures: [{ sequence, occurredAt: 1, detail: 'failed' }] }],
      ['a', pull(1)], ['a', pull(2)], ['a', pull(3)],
    ]));
    service.receiveHandoff('a', { type: 'handoff.previewsAck', through: sequence });
    const ack = { type: 'handoff.pullAck', repo, prNumber: 1, generation: 1, outcome: 'reconciled' } as const;
    service.receiveHandoff('a', { ...ack, outcome: 'pending' });
    service.receiveHandoff('a', { ...ack, prNumber: 2, outcome: 'unlinked' });
    pending.enqueuePull('a', repo, 3);
    service.receiveHandoff('a', { ...ack, prNumber: 3 });
    await vi.advanceTimersByTimeAsync(10_000);
    await first;
    expect(diagnostics).toHaveLength(2);
    await service.sweep();
    expect(sent.splice(0)).toEqual([['a', pull(3, 2)]]);
    service.receiveHandoff('a', { ...ack, prNumber: 3, generation: 2 });
    stalled = false;
    await vi.advanceTimersByTimeAsync(20_000);
    await service.sweep();
    expect(sent.splice(0)).toEqual([['b', pull(1)]]);
    await vi.advanceTimersByTimeAsync(30_000);
    await service.sweep();
    expect(sent.splice(0)).toEqual([['b', pull(1)]]);
    service.receiveHandoff('b', ack);
    await vi.advanceTimersByTimeAsync(60_000);
    await service.sweep();
    expect(sent).toEqual([['a', pull(1)]]);
  });

  test('one sweep claims one page per queue from 100 pages and acknowledges by index', async () => {
    const { conn, store, dir } = fixture();
    store.projects.add({ id: 'a', name: 'a', path: join(dir, 'a'), position: 0 });
    conn.db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 3200)
    INSERT INTO pending_handoffs(project_id, occurred_at, detail, due_at)
      SELECT 'a', 1, 'failed', iif(i = 1, 1, ${Number.MAX_SAFE_INTEGER}) FROM n;
    INSERT INTO github_pulls(project_id, repo, pr_number, pr_kind, local_id, title, url, branch, sync_generation, sync_due_at)
      SELECT project_id, 'o/r', sequence, 'slice', sequence, 'linked', 'u', 'b', 1, 1 FROM pending_handoffs;
  `);
    const sent: ServerToEngine[] = [];
    const wake = vi.fn(() => Promise.resolve());
    const plans: string[] = [];
    const budget = (maxQueries: number, work: (service: Handoffs) => void | Promise<void>) =>
      withinBudget(conn.db, { maxQueries }, db => {
        const { pendingHandoffs } = new GlobalStore({
          db, transaction: conn.transaction.bind(conn), changed: conn.changed.bind(conn),
          prepare(sql) {
            const plan = conn.db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n');
            expect(plan).not.toContain('TEMP B-TREE');
            plans.push(plan);
            return db.prepare(sql);
          },
        });
        return work(new Handoffs({
          pending: pendingHandoffs, diagnose: reason => { throw new Error(reason); },
          engines: { wake, send: (_, message) => { sent.push(message); return true; } },
        }));
      });

    await budget(3, service => service.sweep());
    expect(wake).toHaveBeenCalledTimes(1);
    const previews = sent.filter(message => message.type === 'handoff.previews');
    expect(previews).toHaveLength(1);
    const firstPage = Array.from({ length: 32 }, (_, i) => i + 1);
    expect(previews[0]!.failures.map(row => row.sequence)).toEqual(firstPage);
    const pulls = sent.filter(message => message.type === 'handoff.pull');
    expect(pulls.map(row => row.prNumber).sort((a, b) => a - b)).toEqual(firstPage);
    for (const index of ['pending_handoffs_due', 'pending_handoffs_project', 'github_pulls_sync_due']) {
      expect(plans.join('\n')).toMatch(new RegExp(`SEARCH .* INDEX ${index}\\b`));
    }
    await budget(2, service => service.receiveHandoff('a', { type: 'handoff.previewsAck', through: 32 }));
    await budget(1, service => service.receiveHandoff('a', {
      type: 'handoff.pullAck', repo: 'o/r', prNumber: 1, generation: 1, outcome: 'reconciled',
    }));
    expect(store.pendingHandoffs.claimPreviews()?.failures[0]?.sequence).toBe(33);
    expect(conn.prepare("SELECT sync_due_at FROM github_pulls WHERE project_id = 'a' AND pr_number = 1").get()?.sync_due_at).toBeNull();
  });
});

describe('inbox-parity', () => {
  /** A forked engine stand-in that only talks. */
  function fakeChild() {
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, { connected: true, channel: {}, send: () => true, kill: () => true, disconnect: () => undefined });
    return { child: child as unknown as EngineChild, say: (message: EngineToServer) => void emitter.emit('message', message) };
  }

  test('two projects\' reports and the host\'s own faults serve one view, and alert exactly its High items, once each', async () => {
    const store = controlStore({ now: PARITY_NOW });
    const hostInbox = new HostInbox({ store, now: () => PARITY_NOW });
    const toasts: ServerToast[] = [];
    const notifications = new NotificationService({
      settings: () => store.settings.get(), isWatched: () => false, push: { dispatch: async () => undefined as never }, onToast: (toast) => void toasts.push(toast),
    });
    const alerts: InboxAlert[] = [];
    const alert = (due: readonly InboxAlert[]) => void alerts.push(...due);
    const engines: ReturnType<typeof fakeChild>[] = [];
    const supervisor = new EngineSupervisor({
      store, leases: new LeaseArbiter(store, { governor: testGovernor().governor, ttlMs: 60_000, send: () => true, now: () => PARITY_NOW }),
      route: () => undefined, catalog: () => [], subscriptions: () => [],
      spawn: () => {
        const engine = fakeChild();
        engines.push(engine);
        return engine.child;
      },
      receiveHead: (projectId, head) => alert(hostInbox.receiveHead(projectId, head)),
    });
    const wake = async (projectId: string) => {
      const held = supervisor.hold(projectId);
      const engine = engines.at(-1)!;
      engine.say({ type: 'lifecycle.ready', version: '3.0.0' });
      await held;
      return engine;
    };
    // a project's first head is only the starting point
    const woken = { 'p-a': await wake('p-a'), 'p-b': await wake('p-b') };
    for (const engine of Object.values(woken)) engine.say({ type: 'sync.inbox', head: { items: [], counts: { high: 0 } } });

    store.subscriptions.save(store.subscriptions.builtIn('claude')!);
    for (const signedIn of [true, false]) store.subscriptions.replaceQuotaWindows('claude', [], PARITY_NOW, signedIn);
    store.previews.save({ projectId: 'p-a', state: 'failed', url: null, pinned: false, config: null, lastActiveAt: 900 });
    alert(hostInbox.sweep());
    for (const [projectId, engine] of Object.entries(woken)) engine.say({ type: 'sync.inbox', head: PARITY_HEADS[projectId as keyof typeof woken] });
    alert(hostInbox.sweep());

    const read = systemViews(store, () => 'cold', undefined, undefined, () => PARITY_NOW, hostInbox);
    expect(webInbox(read)).toEqual(PARITY_VIEW);

    for (const { projectId, item } of alerts) await notifications.alert(projectId, item);
    const listed = [...PARITY_VIEW.host!.items, ...PARITY_VIEW.projects.flatMap(({ projectId, items }) => items.map((item) => ({ projectId, item })))];
    const high = listed.filter(({ item }) => item.priority === 'high').map(({ projectId, item }) => `${projectId ?? 'host'}:${item.kind}:${item.entityId}:${item.occurrence}`);
    expect(high).toHaveLength(Object.values(PARITY_HIGH).reduce((total, count) => total + count, 0));
    expect(toasts.map((toast) => toast.id).sort()).toEqual(high.sort());
  });

  function webInbox(read: ReturnType<typeof systemViews>) {
    const patch = { type: 'view.patch', subId: 'home', rev: 1, view: read('globalInbox') };
    const { view } = viewPatch.parse(JSON.parse(JSON.stringify(patch)));
    if (view.name !== 'globalInbox') throw new Error('Missing Home Inbox');
    return view.value;
  }

});

describe('inbox-scale', () => {
  beforeEach(() => void vi.useFakeTimers({ now: 1_000 }));
  afterEach(() => void vi.useRealTimers());

  const PROJECTS = Array.from({ length: 20 }, (_, at) => `p-${String(at).padStart(2, '0')}`);
  const [WARM, COLD] = [PROJECTS.slice(0, 4), PROJECTS.slice(4)];

  /** A forked engine stand-in that exits cleanly when asked to drain; `crash` ends it unasked. */
  function fakeChild() {
    const emitter = new EventEmitter();
    const exit = (code: number): void => {
      Object.assign(child, { connected: false, channel: null });
      emitter.emit('exit', code, null);
    };
    const send = (message: ServerToEngine): boolean => {
      if (message.type === 'lifecycle.drain') exit(0);
      return true;
    };
    const child = Object.assign(emitter, { connected: true, channel: {} as object | null, send, kill: () => (exit(1), true), disconnect: () => undefined });
    return { child: child as unknown as EngineChild, crash: () => exit(1), say: (message: EngineToServer) => void emitter.emit('message', message) };
  }

  /** A head of `count` open questions, the newest last. */
  function questions(count: number, snoozedUntil: number | null = null): InboxHead {
    const items = Array.from({ length: count }, (_, at) => ({
      kind: 'question' as const, entityId: String(at + 1), occurrence: '1', title: `Q${at + 1}`, subtitle: 'Lead',
      occurredAt: at + 1, readAt: null, snoozedUntil, priority: 'high' as const, badge: 'Question', canDismiss: false, canSnooze: true,
      alertKey: 'highQuestion' as const, actions: [{ verb: 'answer' as const, label: 'Answer' }],
    }));
    return { items, counts: { high: snoozedUntil === null ? count : 0 } };
  }

  /** The server's Inbox path over 20 registered projects, wired as `main.ts` wires it, with one socket following the view. */
  function host() {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-scale-'));
    const { store, conn } = openGlobalStore(join(dir, 'global.db'));
    onTestFinished(() => {
      conn.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    PROJECTS.forEach((id, position) => store.projects.add({ id, name: id, path: `/projects/${id}`, position }));
    const engines = new Map<string, ReturnType<typeof fakeChild>>();
    const spawn = vi.fn(({ id }: { id: string }) => {
      const engine = fakeChild();
      engines.set(id, engine);
      return engine.child;
    });
    const leases = new LeaseArbiter(store, { governor: testGovernor().governor, ttlMs: 60_000, send: () => true, now: Date.now });
    const hostInbox = new HostInbox({ store });
    const alerts: InboxAlert[] = [];
    const supervisor = new EngineSupervisor({
      store, leases, spawn, route: () => undefined, catalog: () => [], subscriptions: () => [],
      receiveHead: (projectId, head) => void alerts.push(...hostInbox.receiveHead(projectId, head)),
    });
    const wake = async (projectId: string) => {
      const held = supervisor.hold(projectId);
      const engine = engines.get(projectId)!;
      engine.say({ type: 'lifecycle.ready', version: '3.0.0' });
      await held;
      return engine;
    };
    const follow = () => {
      const mux = new Multiplexer({
        global: {}, engines: supervisor, project: { rpcs: {}, views: {}, streams: {} },
        readView: systemViews(store, (projectId) => supervisor.state(projectId)),
      });
      const timer = snoozeTimer(hostInbox, () => {
        alerts.push(...hostInbox.sweep());
        mux.changed('globalInbox');
      });
      conn.onChange(({ table }) => {
        if (table !== 'inbox_head' && table !== 'inbox_head_meta') return;
        timer.arm();
        mux.changed('globalInbox');
      });
      timer.arm();
      const got: { view: { value: GlobalInbox } }[] = [];
      mux.connect({ isLocal: true, send: (text) => void got.push(JSON.parse(text) as (typeof got)[number]), close: () => undefined })
        .message(JSON.stringify({ type: 'view.sub', subId: 'i', view: { name: 'globalInbox' } }));
      return { close: timer.close, project: (id: string) => got.at(-1)?.view.value.projects.find((head) => head.projectId === id), all: () => got.at(-1)!.view.value.projects };
    };
    return { store, supervisor, spawn, wake, follow, alerts, engines };
  }

  test('the global Inbox over 20 projects wakes no sleeping engine and lists each one bounded, newest first', async () => {
    const { store, supervisor, spawn, wake, follow } = host();
    for (const id of COLD) storeInboxHead(store.inboxHead, id, questions(3), Date.now());
    for (const id of WARM) (await wake(id)).say({ type: 'sync.inbox', head: questions(50) });
    // High items have their own, larger cap, so all 60 are kept
    storeInboxHead(store.inboxHead, COLD[0]!, questions(60), Date.now());

    const view = follow();
    await vi.advanceTimersByTimeAsync(0);

    expect(view.all().map((head) => head.projectId).sort()).toEqual(PROJECTS);
    expect(spawn).toHaveBeenCalledTimes(WARM.length);
    expect(COLD.filter((id) => supervisor.state(id) !== 'cold')).toEqual([]);
    expect(view.project(COLD[0]!)).toMatchObject({ counts: { high: 60 } });
    expect(view.project(COLD[0]!)!.items.map((item) => item.title)).toEqual(Array.from({ length: 60 }, (_, at) => `Q${60 - at}`));
    expect(view.project(COLD[1]!)!.items.map((item) => item.title)).toEqual(['Q3', 'Q2', 'Q1']);
    view.close();
  });

});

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

});
