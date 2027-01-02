import { type EngineToServer, type InboxHead, serverToEngine, type ServerToEngine, engineToServer, viewPatch, type ServerToast, type GlobalInbox } from '@relay-v3/contract';
import { EventEmitter, once } from 'node:events';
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
import { PARITY_HEADS, PARITY_HIGH, PARITY_HOST, parityPage, PARITY_NOW, PARITY_VIEW } from '@relay-v3/contract/testing';
import { fork } from 'node:child_process';
import { build } from 'esbuild';
import { HostInbox, type InboxAlert } from '../../src/control/host-inbox';
import { NotificationService } from '../../src/http/notifications';
import { systemViews } from '../../src/ws/system-views';
import { TriggerWake } from '../../src/control/trigger-wake';
import { Multiplexer } from '../../src/ws/multiplexer';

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

  test('a reported head preserves the message position and worktree origin until the next report replaces it', async () => {
    const { store, start } = host();
    const engine = await start();

    engine.say({ type: 'sync.inbox', head });
    const item = Object.fromEntries(Object.entries(head.items[0]!).filter(([field]) => field !== 'snoozedUntil'));
    expect(globalInbox(store.inboxHead, 5_000).projects).toEqual([{ projectId: 'p-a', syncedAt: 5_000, stale: false, counts: head.counts, items: [item] }]);

    engine.say({ type: 'sync.inbox', head: { items: [], counts: { high: 0 } } });
    expect(globalInbox(store.inboxHead, 5_000).projects[0]?.items).toEqual([]);
  });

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

  test('a drained engine whose channel never closes still stops, its head marked stale', async () => {
    const { store, supervisor, start } = host();
    const engine = await start();
    engine.say({ type: 'sync.inbox', head });

    const stopped = supervisor.stop('p-a');
    engine.exit();
    await vi.advanceTimersByTimeAsync(5_000);
    await stopped;
    expect(supervisor.state('p-a')).toBe('cold');
    expect(store.inboxHead.listAll(Date.now())[0]?.stale).toBe(true);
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

  test('the serialized host pages for Lead match Home’s open and snoozed decisions for each calling project', async ctx => {
    const now = () => PARITY_NOW;
    const store = controlStore({ now: PARITY_NOW });
    const inbox = new HostInbox({
      store, now,
      joinRequests: () => [{ requestId: 'join', name: 'box', checkCode: 'ABC234', requestedAt: 5, expiresAt: 600_000 }],
    });
    store.projects.add({ id: 'p1', name: 'One', path: '/projects/one', position: 2 });
    const pull = { repo: 'o/r', prNumber: 7, prKind: 'slice', localId: 's', title: 'Login', url: 'https://github.com/o/r/pull/7', branch: 'login' } as const;
    for (const projectId of ['p1', 'p-b']) {
      store.previews.save({ projectId, state: 'failed', url: null, pinned: false, config: null, lastActiveAt: 900 });
      store.githubPulls.syncProjectPulls(projectId, [pull]);
      store.githubPulls.recordObservation(projectId, 7, {
        headSha: 'h', ci: 'red', review: 'comment', conflict: 'merge', summary: {}, nextAt: 1,
      });
    }
    store.subscriptions.save(store.subscriptions.builtIn('claude')!);
    for (const signedIn of [true, false]) store.subscriptions.replaceQuotaWindows('claude', [], now(), signedIn);
    inbox.triage({ op: 'snooze', kind: 'preview_down', entityId: 'p1', occurrence: '900', until: now() + 100 });
    inbox.triage({ op: 'snooze', kind: 'sign_in', entityId: 'claude', occurrence: String(now()), until: now() + 200 });

    const home = webInbox(systemViews(store, () => 'cold', undefined, undefined, now, inbox)).host!;
    expect(home).toEqual(PARITY_HOST);

    const page = (input: Parameters<HostInbox['page']>[1], projectId = 'p1') => {
      const answer = { name: 'host.inbox', output: inbox.page(projectId, { limit: 1, ...input }) };
      const reply = serverToEngine.parse(JSON.parse(JSON.stringify({ type: 'host.answer', callId: 1, answer })));
      if (reply.type !== 'host.answer' || reply.answer.name !== 'host.inbox') throw new Error('Missing host Inbox');
      return reply.answer.output;
    };
    const first = page({});
    expect(first).toEqual(parityPage());
    expect(page({ snoozedAfter: first.snoozedNext! })).toEqual(parityPage(0, 1));
    let next = first.next;
    for (let index = 1; index < first.counts.open; index++) {
      const result = page({ after: next! });
      expect(result).toEqual(parityPage(index));
      next = result.next;
    }

    const root = mkdtempSync(join(tmpdir(), 'inbox-'));
    ctx.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const program = join(root, 'lead.mjs');
    await build({ platform: 'node', format: 'esm', bundle: true, outfile: program, stdin: {
      resolveDir: import.meta.dirname,
      contents: "import { runRoutingChild } from '../../../engine/src/pipeline/assembled.fixture'; await runRoutingChild(process.argv[2], Number(process.argv[3]), 'inbox');",
    } });
    const child = fork(program, [root, String(now())], { execArgv: [], timeout: 5000 });
    const exited = once(child, 'exit');
    ctx.onTestFinished(async () => {
      if (child.connected) child.disconnect();
      await exited;
    });
    const receive = async () => {
      const [frame] = await once(child, 'message', { signal: AbortSignal.timeout(3000) });
      return frame;
    };
    const readLead = async (projectId: string, after?: unknown) => {
      child.send({ type: 'inbox', projectId, after });
      const frame = engineToServer.parse(await receive());
      if (frame.type !== 'host.call' || frame.call.name !== 'host.inbox') throw new Error('Expected host Inbox request');
      const output = page(frame.call.input, projectId);
      child.send({ type: 'host.answer', callId: frame.callId, answer: { name: 'host.inbox', output } });
      const result = await receive() as { type: string; page: { more: { source: string }[] } };
      expect(result.type).toBe('result');
      return result.page;
    };
    const verifyPages = async () => {
      const view = webInbox(systemViews(store, () => 'cold', undefined, undefined, now, inbox)).host!;
      for (const id of ['p1', 'p-b']) {
        const visible = (entry: { projectId?: string }) => !entry.projectId || entry.projectId === id;
        const items = view.items.filter(visible);
        const sleeping = view.snoozed.filter(visible);
        const position = ({ priority, kind, entityId, occurredAt, occurrence }: typeof items[number]['item']) =>
          ({ priority, kind, entityId, occurredAt, occurrence });
        const check = async (open: number | null, asleep: number | null, after?: unknown) => {
          const result = await readLead(id, after);
          const more = [];
          if (open !== null && open + 1 < items.length) more.push({ source: 'host', position: position(items[open]!.item) });
          if (asleep !== null && asleep + 1 < sleeping.length) {
            const { item, until } = sleeping[asleep]!;
            more.push({ source: 'hostSnoozed', position: { ...position(item), until } });
          }
          expect(result).toEqual({
            items: open === null ? [] : items.slice(open, open + 1).map(({ item, ...details }) => ({
              ...item, ...details, subtitle: details.prNumber ? '' : item.subtitle,
            })),
            snoozed: asleep === null ? [] : sleeping.slice(asleep, asleep + 1).map(({ item, until, ...details }) => ({ item: { ...item, ...details }, until })),
            counts: { high: after ? Number(open !== null) : items.length, normal: 0, low: 0 },
            hostCounts: { open: items.length, snoozed: sleeping.length }, more, incomplete: false,
          });
          return result.more;
        };
        const firstPage = await check(0, 0);
        let cursor = firstPage.find(row => row.source === 'host');
        for (let i = 1; i < items.length; i++) [cursor] = await check(i, null, cursor);
        cursor = firstPage.find(row => row.source === 'hostSnoozed');
        for (let i = 1; i < sleeping.length; i++) [cursor] = await check(null, i, cursor);
      }
    };
    await verifyPages();
    const old = { kind: 'github_ci', entityId: 'p1#7', occurrence: 'red' } as const;
    inbox.triage({ op: 'dismiss', ...old });
    expect(page({}).counts.open).toBe(first.counts.open - 1);
    await verifyPages();
    const failedChecks = [{ name: 'lint', url: 'https://github.com/o/r/actions/runs/42', annotations: [{ level: 'FAILURE', message: 'Missing value' }] }];
    store.githubPulls.recordObservation('p1', 7, {
      headSha: 'new', ci: 'red-again', review: 'comment', conflict: 'merge', summary: { v: 1, detail: { failedChecks } }, nextAt: 2,
    });
    expect(() => inbox.triage({ op: 'undismiss', ...old })).toThrow(expect.objectContaining({ code: 'conflict' }));
    expect(page({}).items[0]).toMatchObject({ item: { occurrence: 'red-again' }, evidence: { kind: 'github_ci', failedChecks } });
    await verifyPages();
  });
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

  test('a snoozed question in each of 20 sleeping projects resurfaces and alerts once when due, waking no engine', async () => {
    const { store, supervisor, spawn, wake, follow, alerts } = host();
    for (const id of PROJECTS.slice(1)) storeInboxHead(store.inboxHead, id, questions(1, 3_600_000), Date.now());
    const view = follow();
    (await wake('p-00')).say({ type: 'sync.inbox', head: questions(0) });
    (await wake('p-00')).say({ type: 'sync.inbox', head: questions(1, 3_600_000) });
    await supervisor.stop('p-00');
    await vi.advanceTimersByTimeAsync(0);
    expect(view.project('p-00')).toMatchObject({ stale: false, counts: { high: 0 }, items: [] });
    expect(alerts).toEqual([]);

    await vi.advanceTimersByTimeAsync(3_600_000 - Date.now());

    expect(view.all().map((head) => [head.counts.high, head.items.length])).toEqual(PROJECTS.map(() => [1, 1]));
    expect(alerts.map((alert) => alert.projectId).sort()).toEqual(PROJECTS);
    expect(new HostInbox({ store }).sweep()).toEqual([]);
    expect(PROJECTS.filter((id) => supervisor.state(id) !== 'cold')).toEqual([]);
    expect(spawn).toHaveBeenCalledTimes(1);
    view.close();
  });

  test('a crashed engine that only waits on the owner keeps its stale head until one scheduled recovery', async () => {
    const { store, supervisor, spawn, wake, follow, engines } = host();
    for (const id of COLD) storeInboxHead(store.inboxHead, id, questions(1), Date.now());
    const view = follow();
    const engine = await wake('p-00');
    engine.say({ type: 'sync.summary', summary: { title: '', active: 0, queued: 0, releaseReady: 0, updatedAt: 1_000 } });
    engine.say({ type: 'sync.inbox', head: questions(2) });

    engine.crash();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(view.project('p-00')).toMatchObject({ stale: true, counts: { high: 2 }, items: [{ title: 'Q2' }, { title: 'Q1' }] });
    expect(view.all().filter((head) => head.stale)).toHaveLength(1);
    expect(supervisor.state('p-00')).toBe('cold');
    expect(spawn).toHaveBeenCalledTimes(1);

    const scheduler = new TriggerWake({
      engines: supervisor, exists: id => store.projects.get(id) !== undefined, now: Date.now, persistence: store.triggerHints,
    });
    const recovery = scheduler.sweep();
    await vi.advanceTimersByTimeAsync(0);
    const recovered = engines.get('p-00')!;
    recovered.say({ type: 'lifecycle.ready', version: '3.0.0' });
    expect(await recovery).toEqual(['p-00']);
    recovered.say({ type: 'sync.inbox', head: questions(1) });
    await vi.advanceTimersByTimeAsync(0);
    expect(view.project('p-00')).toMatchObject({ stale: false, items: [{ title: 'Q1' }] });
    recovered.crash();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await scheduler.sweep()).toEqual([]);
    expect(supervisor.state('p-00')).toBe('cold');
    expect(spawn).toHaveBeenCalledTimes(2);
    view.close();
  });
});
