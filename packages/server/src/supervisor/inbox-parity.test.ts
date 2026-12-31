import { engineToServer, serverToEngine, viewPatch, type EngineToServer, type ServerToast } from '@relay-v3/contract';
import { PARITY_HEADS, PARITY_HIGH, PARITY_HOST, parityPage, PARITY_NOW, PARITY_VIEW } from '@relay-v3/contract/testing';
import { expect, test } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { controlStore, testGovernor } from '../control/fixture';
import { HostInbox, type InboxAlert } from '../control/host-inbox';
import { NotificationService } from '../http/notifications';
import { EngineSupervisor, LeaseArbiter, type EngineChild } from '../index';
import { systemViews } from '../ws/system-views';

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
