import type { SliceId, SessionId } from '@relay-v3/contract';
import { DomainEventsStore, ItemPayloads } from '@relay-v3/storage';
import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, expect, test, vi } from 'vitest';
import { WakeScheduler } from '../acp/wakes';
import { ArchitectureService } from '../architecture/service';
import { EventDispatcher } from '../events/dispatcher';
import { listeners } from '../events/listeners';
import { addOrigin, commit, fakeGitHub, testWorktrees } from '../git/fixture';
import * as github from '../git/github';
import { prepareTargets, syncOpenPrStates } from '../git/milestone-branch';
import { subscription } from '../routing/fixture';
import { composeTools } from '../tools/actions';
import { pipelineTools } from '../tools/pipeline-tools';
import { ChatQueue, INTERRUPTED } from '../views/chat-queue';
import { LEAD_CHAT, seedPrimaryLead } from '../views/fixture';
import { recoverHandovers } from '../views/handover-recovery';
import { inboxSource } from '../views/inbox';
import { dispatchPending, openRuns, pipelineFacts, routingStores, scheduledAudit, type runToBoundary } from './assembled.fixture';
import { addSlice, idleMergeQueue, scriptedAdapters, testRunner, workflow } from './fixture';
import { settleMove } from './fsm';
import { PipelineCoordinator, type CoordinatorOptions } from './coordinator';
import { TriggerEngine } from './triggers';

type Stores = ReturnType<typeof routingStores>;

let program: string;
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'routing-'));
  program = join(dir, 'boundary.mjs');
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    await build({ platform: 'node', format: 'esm', bundle: true, outfile: program, stdin: {
      resolveDir: import.meta.dirname,
      contents: "import { runToBoundary } from './assembled.fixture'; await runToBoundary(...JSON.parse(process.argv[2]));",
    } });
    return cleanup;
  } catch (error) {
    cleanup();
    throw error;
  }
});

function crash(db: Stores, boundary: Parameters<typeof runToBoundary>[2]) {
  const args = JSON.stringify([db.root, db.clock.now(), boundary]);
  return new Promise<void>((resolve, reject) => {
    execFile(process.execPath, [program, args], { timeout: 5000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      if (error?.signal === 'SIGKILL' && stdout === boundary) resolve();
      else reject(new Error(`Missed ${boundary}: ${stderr}`, { cause: error }));
    });
  });
}

function decisions({ conn, clock, repo, root, blobs }: Stores, kinds: string[]) {
  const view = inboxSource(conn, clock.now).load();
  expect(view.items.map(item => item.kind)).toEqual(kinds);
  const tools = composeTools(pipelineTools({
    conn, repoDir: repo, recordsDir: root, blobs, now: clock.now, projectId: 'p1',
    pipeline: {} as never, chats: {} as never, host: async () => { throw new Error('offline'); },
  }));
  expect(conn.prepare('SELECT id FROM turns WHERE session_id = ?').all(LEAD_CHAT)).toEqual([]);
  const closed = conn.prepare("SELECT 1 FROM domain_events WHERE kind = 'milestone.completed'").get();
  expect(conn.prepare(`SELECT kind, destination FROM event_deliveries JOIN domain_events USING(event_id)
    WHERE listener = 'lead'`).all()).toEqual(closed ? [{ kind: 'milestone.completed', destination: 'primary' }] : []);
  return expect(tools.chat!({ action: 'inbox' }, { role: 'lead', sessionId: LEAD_CHAT, dispatchId: null })).resolves.toEqual({
    ...view, items: view.items.map(item => ({ ...item, projectId: 'p1' })), incomplete: true,
  });
}

function triggers({ conn, clock }: Stores) {
  return new TriggerEngine({ conn, workflows: () => [workflow('research')], playbooks: openRuns(conn, clock.now()), now: clock.now });
}

test('a preview committed before the first hint survives both sides of ACK and starts exactly one run', async ctx => {
  const db = routingStores(ctx);
  const { clock, blobs } = db;
  seedPrimaryLead(db.conn, LEAD_CHAT);
  const generation = db.host.triggerHints.starting('p1', clock.now());
  await crash(db, 'before hint');
  db.restartProject();
  await crash(db, 'host commit');
  db.restartHost();
  const [due] = db.host.triggerHints.page(clock.now()).rows;
  expect(due).toMatchObject({ projectId: 'p1', generation });
  const next = db.host.triggerHints.claim(due!, clock.now())!;
  const hint = { nextScheduleAt: null, hasPreviewTrigger: true };
  db.host.triggerHints.drained('p1', generation, hint);
  expect(db.host.triggerHints.due(clock.now())).toEqual(['p1']);
  const [failed] = db.host.previews.failed();
  const through = failed!.failureOccurrence;
  for (const boundary of ['before ACK', 'after ACK'] as const) {
    await crash(db, boundary);
    db.restartProject();
    db.restartHost();
    clock.add(30_000);
    expect(db.conn.prepare('SELECT kind, occurrence, listener, destination, state FROM domain_events JOIN event_deliveries USING(event_id)').all())
      .toEqual([{ kind: 'preview.unhealthy', occurrence: String(through), listener: 'trigger:preview_unhealthy', destination: 't', state: 'pending' }]);
  }
  expect(db.host.pendingHandoffs.claimPreviews()).toBeUndefined();
  expect(db.host.previews.failed()).toEqual([failed]);
  const receiver = triggers(db);
  await dispatchPending(db.conn, blobs, listeners(db.conn, blobs));
  receiver.close();
  db.restartProject();
  expect(db.conn.prepare('SELECT trigger_id FROM runs').all()).toEqual([{ trigger_id: 't' }]);
  expect(db.conn.prepare('SELECT state, attempts FROM event_deliveries').all()).toEqual([{ state: 'delivered', attempts: 1 }]);
  expect(db.conn.prepare('SELECT id FROM agent_mail').all()).toEqual([]);
  await decisions(db, []);
  db.host.triggerHints.drained('p1', next, hint);
  expect(db.host.triggerHints.due(clock.now())).toEqual([]);
});

function coordinator({ conn, blobs, root, repo, clock }: Stores, publish?: CoordinatorOptions['release']['publish']) {
  return new PipelineCoordinator({
    conn, blobs, now: clock.now, worktrees: testWorktrees(conn, root, repo),
    steps: scriptedAdapters().adapters, mergeQueue: idleMergeQueue(), settled: async () => undefined,
    snapshots: () => !publish ? { workflows: null, quota: null, config: null } : ({
      workflows: { workflows: [workflow('release', {}, { publish: { max_retries: 0 } })], catalog: [] },
      quota: { subscriptions: [subscription('claude', 0)] }, config: null,
    }),
    release: {
      notes: async () => ({ notes: 'Delivery', version: 'v1.0.0' }), check: async () => undefined,
      publish: publish ?? { publish: async () => { throw new Error('Unexpected release'); } },
    },
  });
}

async function queueWork(db: Stores) {
  const { conn, blobs, clock } = db;
  seedPrimaryLead(conn, LEAD_CHAT);
  const owners = ['owner', 'lead'];
  for (const id of owners) addSlice(conn, id, 'planned');
  // Queue through the RPC handlers before the first workflow snapshot lets the pump start work.
  const pipeline = coordinator(db);
  const owner = 'owner' as SliceId;
  await pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: owner });
  await pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: 'lead' as SliceId, leadSessionId: LEAD_CHAT as SessionId });
  conn.transaction(() => settleMove(conn, {
    sliceId: owner, event: 'hold', at: clock.now(), hold: { code: 'needs_decision', reason: 'Confirm changes' },
  }, { blobs }, prepareTargets));
  await decisions(db, ['slice']);
  const card = { questionKind: 'approval', title: 'Retry build', binding: { kind: 'slice', id: 'owner' },
    approval: { gate: { revision: { generation: 1, hold: { code: 'needs_decision', since: clock.now(), runId: null } } } } };
  conn.prepare("INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES (1, ?, 'question:1', 1, 'question', 1, 1)").run(LEAD_CHAT);
  const payloads = new ItemPayloads(conn, blobs, clock.now);
  const answer = (state: string) => payloads.write(1, JSON.stringify({ ...card, state, approval: { ...card.approval, settledAt: state === 'answered' ? clock.now() : null } }));
  answer('open');
  await decisions(db, ['approval']);
  answer('answered');
  await pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: owner });
  await pipeline.close();
  const runner = testRunner(conn, scriptedAdapters().adapters, clock);
  await decisions(db, []);
  expect(conn.prepare('SELECT DISTINCT batch_id FROM slices WHERE batch_id IS NOT NULL').all()).toHaveLength(2);
  for (const [i, id] of owners.entries()) {
    runner.start(id, workflow('docs'));
    conn.prepare("UPDATE slices SET pr_number = ?, pr_state = 'open' WHERE id = ?").run(i + 7, id);
    expect(await runner.run(id)).toEqual({ status: 'done' });
    await decisions(db, []);
  }
  expect(pipelineFacts(conn).map(row => row.kind)).toEqual(['slice.held', 'lead.approval_open', 'slice.completed', 'slice.completed', 'milestone.completed']);
}

async function mergePulls(db: Stores, tip: string) {
  const { conn, root, repo, clock } = db;
  const pulls = ['owner', 'lead'].map((localId, i) => ({
    repo: 'o/r', localId, prKind: 'slice' as const, prNumber: i + 7, title: localId, branch: localId, url: 'https://github.com/o/r/pull/' + (i + 7),
  }));
  db.host.githubPulls.syncProjectPulls('p1', pulls);
  const observe = (prNumber: number, state: string) => db.host.githubPulls.recordObservation('p1', prNumber, {
    headSha: tip, ci: null, review: null, conflict: null, summary: { state }, nextAt: clock.now(),
  });
  observe(7, 'CLOSED');
  const stale = db.host.pendingHandoffs.claimPulls()[0]!;
  observe(7, 'OPEN');
  observe(7, 'MERGED');
  db.restartHost();
  expect(db.host.pendingHandoffs.acknowledgePull('p1', { ...stale, type: 'handoff.pullAck', outcome: 'reconciled' })).toBe(false);
  const [first] = db.host.pendingHandoffs.claimPulls();
  expect(first).toMatchObject({ prNumber: 7, generation: stale.generation + 1 });

  // Supply normalized adapter results. Git ancestry and settlement still run against the private clone.
  const list = vi.spyOn(github, 'listPullRequestsForSync');
  const sync = (lastMerged: boolean) => {
    list.mockResolvedValue({ ok: true, value: { unresolved: [], pulls: pulls.map(pull => ({
      number: pull.prNumber, url: pull.url, head: pull.branch, base: 'main', headCommit: tip,
      state: pull.prNumber === 7 || lastMerged ? 'merged' : 'open', mergeCommit: tip,
    })) } });
    return syncOpenPrStates({ conn, worktrees: testWorktrees(conn, root, repo), run: fakeGitHub(() => undefined).run, now: clock.now });
  };
  try {
    expect(await sync(false)).toMatchObject({ settled: 1, merged: { sliceIds: ['owner'] }, waiting: [] });
    expect(conn.prepare('SELECT id FROM releases').all()).toEqual([]);
    expect(db.host.pendingHandoffs.acknowledgePull('p1', { ...first!, type: 'handoff.pullAck', outcome: 'reconciled' })).toBe(true);
    observe(8, 'MERGED');
    const [last] = db.host.pendingHandoffs.claimPulls();
    expect(last).toMatchObject({ prNumber: 8 });
    expect(await sync(true)).toMatchObject({ settled: 1, merged: { sliceIds: ['lead'] }, waiting: [] });
  } finally {
    list.mockRestore();
  }
}

test('independent queues finish through a blocked listener, partial merge and restart before release drive', async ctx => {
  const db = routingStores(ctx);
  const { conn, blobs, clock, repo, root } = db;
  const tip = commit(repo, { 'packages/web/src/screens/Home.ts': 'export const version = 1;' });
  addOrigin(root, repo);
  conn.db.exec("UPDATE project_settings SET release_policy = 'auto_on_milestone', target_branch = 'main'");
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const preparing = new Promise<void>(resolve => { entered = resolve; });
  const routes = listeners(conn, blobs, { auditSubscription: event => ({
    revision: () => event === 'after_merge' ? 1 : null,
    prepare: async () => { entered(); await blocked; return () => 'delivered'; },
  }) });
  await queueWork(db);
  const dispatcher = new EventDispatcher(conn, blobs, routes);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const receipts = () => conn.prepare('SELECT listener, state FROM event_deliveries ORDER BY listener, state').all();
  try {
    dispatcher.start();
    await vi.advanceTimersByTimeAsync(0);
    await preparing;
    expect(receipts()).toEqual([
      { listener: 'audit:after_merge', state: 'claimed' }, { listener: 'audit:after_merge', state: 'pending' },
      { listener: 'lead', state: 'delivered' },
    ]);
    await mergePulls(db, tip);
    expect(conn.prepare('SELECT DISTINCT pr_state, landed_branch, landed_to FROM slices').all())
      .toEqual([{ pr_state: 'merged', landed_branch: 'main', landed_to: tip }]);
    expect(receipts()[0]?.state).toBe('claimed');
    await decisions(db, []);
  } finally {
    release();
    await vi.advanceTimersByTimeAsync(2);
    await dispatcher.drain();
    vi.useRealTimers();
  }
  expect(receipts().map(row => row.state)).toEqual(['delivered', 'delivered', 'delivered']);
  await crash(db, 'before drive');
  const live = db.restartProject();
  db.restartHost();
  clock.add(30_000);
  const replay = db.host.pendingHandoffs.claimPulls();
  expect(replay).toMatchObject([{ prNumber: 8, generation: 1 }]);
  expect(await syncOpenPrStates({ conn: live, worktrees: testWorktrees(live, root, repo), run: fakeGitHub(() => undefined).run, now: clock.now }))
    .toMatchObject({ settled: 0, waiting: [] });
  expect(db.host.pendingHandoffs.acknowledgePull('p1', { ...replay[0]!, type: 'handoff.pullAck', outcome: 'reconciled' })).toBe(true);
  const train = () => db.conn.prepare('SELECT id, state, idempotency_key FROM releases').all();
  const id = String(train()[0]?.id);
  expect(train()).toEqual([{ id, state: 'pending', idempotency_key: 'm1:1' }]);
  const published: string[] = [];
  let available = false;
  const driver = () => coordinator(db, { publish: async ({ idempotencyKey, version }) => {
    if (!available) throw new Error('registry unavailable');
    published.push(idempotencyKey);
    return { version, commitId: tip };
  } });
  const reached = (state: string) => new Promise<void>(resolve => {
    const off = db.conn.onChange(({ table }) => {
      if (table === 'releases' && train()[0]?.state === state) {
        off();
        resolve();
      }
    });
  });
  const runner = driver();
  try {
    await runner.recover();
    const ready = reached('awaiting_gate');
    runner.resume();
    await ready;
    await decisions(db, ['release']);
    const readyOccurrence = inboxSource(live, clock.now).load().items[0]!.occurrence;
    const held = reached('held');
    await runner.handlers['release.decide']({ releaseId: id, decision: 'go' });
    await held;
    await decisions(db, ['release']);
    expect(inboxSource(live, clock.now).load().items[0]!.occurrence).not.toBe(readyOccurrence);
  } finally {
    await runner.close();
  }
  db.restartProject();
  const audit = scheduledAudit(db.conn, root, repo, blobs, 'release_shipped');
  const resumed = driver();
  try {
    await resumed.recover();
    resumed.resume();
    await decisions(db, ['release']);
    available = true;
    const shipped = reached('released');
    await resumed.handlers['release.decide']({ releaseId: id, decision: 'retry' });
    await shipped;
    resumed.resume();
  } finally {
    await resumed.close();
    await audit.architecture.close();
  }
  expect(published).toEqual(['m1:1']);
  expect(train()).toEqual([{ id, state: 'released', idempotency_key: 'm1:1' }]);
  expect(db.conn.prepare('SELECT state, release_id FROM slices').all()).toEqual(Array(2).fill({ state: 'released', release_id: id }));
  await decisions(db, []);
  expect(pipelineFacts(db.conn).map(row => row.kind)).toEqual(['slice.held', 'lead.approval_open', 'slice.completed', 'slice.completed', 'milestone.completed',
    'pr.merged', 'pr.merged', 'milestone.target_reached', 'release.shipped']);
  await recoverAudit(db);
  await recoverLead(db);
});

async function recoverAudit(db: Stores) {
  const { repo, blobs, clock } = db;
  await crash(db, 'before acceptance');
  const live = db.restartProject();
  expect(live.prepare('SELECT work_key FROM lead_background').all()).toEqual([]);
  const events = new DomainEventsStore(live, blobs);
  clock.add(30_000);
  const [expired] = events.due('audit:release_shipped', clock.now());
  expect(expired).toMatchObject({ state: 'claimed', attempts: 1 });
  live.transaction(() => events.claim(expired!, clock.now(), expired!.configRevision));
  clock.add(5000);
  await crash(db, 'published');
  const published = db.restartProject();
  const run = published.prepare("SELECT work_key FROM lead_background WHERE kind = 'review'").get()!.work_key;
  const next = new ArchitectureService({ conn: published, repoDir: repo, blobs });
  try {
    next.recover();
    next.recover();
    await dispatchPending(published, blobs, listeners(published, blobs, next));
    expect(published.prepare("SELECT state, attempts FROM event_deliveries WHERE listener = 'audit:release_shipped'").all())
      .toEqual([{ state: 'delivered', attempts: 2 }]);
    expect(published.prepare("SELECT subject FROM domain_events WHERE kind = 'architecture.audit_ready'").all()).toEqual([{ subject: run }]);
  } finally {
    await next.close();
  }
}

async function recoverLead(db: Stores) {
  const { blobs, clock } = db;
  await crash(db, 'handover');
  const live = db.restartProject();
  recoverHandovers(live, blobs, clock.now());
  expect(live.prepare('SELECT phase, reason FROM lead_handover').all()).toEqual([{ phase: 'failed', reason: 'interrupted' }]);
  const queue = new ChatQueue(live, blobs, clock.now);
  const work: (() => void)[] = [];
  let finish!: () => void;
  const claimed = new Promise<void>(resolve => { finish = resolve; });
  const scheduler = new WakeScheduler(live, {
    busy: () => false,
    deliver: async (id, prompt, mail) => {
      const { turnId } = live.transaction(() => queue.append(id, queue.store({ text: prompt }, false, 'system'), false, 'system', mail));
      queue.take(id);
      await claimed;
      queue.end(id, turnId, { ...INTERRUPTED, reason: 'the engine stopped' });
      return 'interrupted';
    },
  }, blobs, run => work.push(run), clock.now);
  try {
    scheduler.recover();
    expect(work).toHaveLength(1);
    work.shift()!();
    const turns = live.prepare('SELECT id, source, state FROM turns WHERE session_id = ?').all(LEAD_CHAT);
    expect(turns).toEqual([{ id: expect.any(Number), source: 'system', state: 'running' }]);
    const claim = { recipient_session_id: LEAD_CHAT, wake_turn_id: turns[0]!.id };
    expect(live.prepare('SELECT recipient_session_id, wake_turn_id, body FROM agent_mail ORDER BY id').all()).toEqual([
      { ...claim, body: expect.stringContaining('Milestone "Engine" is complete') },
      { ...claim, body: expect.stringContaining('Architecture Deep audit finished.') },
    ]);
  } finally {
    finish();
    await claimed;
    scheduler.close();
  }
  expect(live.prepare('SELECT wake_turn_id, read_at FROM agent_mail').all()).toEqual(Array(2).fill({ wake_turn_id: null, read_at: null }));
}
