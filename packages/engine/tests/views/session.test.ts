import { DEFAULT_VERSION, EMPTY_CAPABILITIES, problem, type EngineToServer, type SessionId, type SliceId, type Subscription, engineToServer } from '@relay-v3/contract';
import { DomainEventsStore, openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { join } from 'node:path';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { rpc, testEngine } from '../_helpers/views';
import { EngineSession, withLease } from '../../src/views/session';

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const engine: typeof testEngine = (...args) => {
  const built = testEngine(...args);
  made.push(built);
  return built;
};

test('the engine keeps the host snapshots, answers views and RPC, and renews leases over IPC', async () => {
  const { session, sent } = engine();
  await session.receive({ type: 'snapshot.workflows', workflows: [], catalog: [] });
  await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  await session.receive({ type: 'snapshot.config', config: { settings: {} } });
  await session.receive({ type: 'view.sub', subId: 'v1', view: { name: 'plan', projectId: 'p1' } });
  await session.receive({ type: 'rpc.call', callId: 1, call: { name: 'roadmap.get', input: {} } });
  await session.receive({ type: 'rpc.call', callId: 2, call: { name: 'global.server.status', input: {} } });
  const renewed = session.renewLease('lease-1', 'agent');
  const renew = sent.at(-1);
  if (renew?.type !== 'lease.renew') throw new Error('expected a lease.renew');
  await session.receive({ type: 'lease.deny', requestId: renew.requestId, reason: 'expired' });

  expect(session.snapshots).toEqual({ workflows: { workflows: [], catalog: [] }, quota: { subscriptions: [] }, config: { settings: {} }, secrets: {}, mcp: [] });
  const servers = [{ id: 'docs', slug: 'docs', scope: 'all_agents' }] as const;
  await session.receive({ type: 'snapshot.mcp', servers });
  expect(session.snapshots.mcp).toEqual(servers);
  expect(await renewed).toBe('expired');
  expect(sent.slice(0, 4)).toEqual([
    { type: 'lifecycle.ready', version: '3.0.0' },
    { type: 'view.patch', subId: 'v1', rev: 1, view: { name: 'plan', value: { milestones: [] } } },
    { type: 'rpc.answer', callId: 1, answer: { name: 'roadmap.get', output: { milestones: [] } } },
    { type: 'rpc.error', callId: 2, error: { code: 'notFound', message: 'This engine does not answer global.server.status', reason: 'not_available_here' } },
  ]);
  await expect(session.receive({ type: 'snapshot.quota' } as never)).rejects.toThrow();
});

test('a pull can report its generation while a preview page still waits for commit', async () => {
  const { dir, blobs } = engine();
  const conn = openProjectDatabase(join(dir, 'handoff.db'));
  const sent: EngineToServer[] = [];
  let commit!: () => void;
  const session = new EngineSession({
    conn, blobs, version: '3.0.0', checkInFull: false, onClosed: () => undefined, send: message => sent.push(message),
    importPreviews: () => new Promise<void>(resolve => { commit = resolve; }),
    reconcilePull: async () => 'pending',
  });
  made.push({ remove: () => session.drain() });
  const first = { sequence: 2, occurredAt: 12, detail: 'web exited' };
  await expect(session.receive({ type: 'handoff.previews', failures: [first, first] })).rejects.toThrow();
  const importing = session.receive({ type: 'handoff.previews', failures: [first, { ...first, sequence: 5 }] });
  const pull = { repo: 'o/r', prNumber: 9, generation: 4 };
  await session.receive({ type: 'handoff.pull', ...pull });
  expect(sent.slice(1)).toEqual([{ type: 'handoff.pullAck', ...pull, outcome: 'pending' }]);
  const draining = session.receive({ type: 'lifecycle.shutdown' });
  commit();
  await Promise.all([importing, draining]);
  expect(sent[2]).toEqual({ type: 'handoff.previewsAck', through: 5 });
});

test('a refusal that names a reason reaches the server with its reason, values and detail; any other failure stays plain', async () => {
  const { session, sent } = engine({
    'roadmap.get': () => Promise.reject(problem('step_needs_model', { step: 'Build' }, 'raw text')),
    'roadmap.search': () => Promise.reject(new Error('boom')),
  });
  await session.receive({ type: 'rpc.call', callId: 1, call: { name: 'roadmap.get', input: {} } });
  await session.receive({ type: 'rpc.call', callId: 2, call: { name: 'roadmap.search', input: { query: 'x' } } });
  expect(sent.filter((message) => message.type === 'rpc.error')).toEqual([
    { type: 'rpc.error', callId: 1, error: expect.objectContaining({ code: 'failed', reason: 'step_needs_model', params: { step: 'Build' }, detail: 'raw text' }) },
    { type: 'rpc.error', callId: 2, error: { code: 'failed', message: 'boom' } },
  ]);
});

test('a wake\'s token backfill waits for the quota snapshot that names its providers, and ends the backfill even when empty', async () => {
  const { session, sent } = engine();
  const backfills = () => sent.filter((message) => message.type === 'usage.backfill');
  await session.receive({ type: 'lifecycle.wake', projectId: 'p1', usageWatermark: { lastTurnId: 0, alreadyCountedTurnIds: [] } });
  expect(backfills()).toEqual([]);
  await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  expect(backfills()).toEqual([{ type: 'usage.backfill', upToTurnId: 0, buckets: [], final: true }]);
  await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  expect(backfills()).toHaveLength(1);
});

test('a backfilled turn of a generic ACP subscription that launches Copilot is counted as Copilot', async () => {
  const { session, sent, conn } = engine();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('s', 'Lead', 'gh', 'm', 1, 'open', 1, 1);
    INSERT INTO turns (session_id, ordinal, source, state, created_at, ended_at) VALUES ('s', 1, 'step', 'done', 1, ${Date.now()})`);
  await session.receive({ type: 'lifecycle.wake', projectId: 'p1', usageWatermark: { lastTurnId: 0, alreadyCountedTurnIds: [] } });
  const subscription: Subscription = {
    id: 'gh', label: 'GitHub', providerKey: 'acp', launch: { command: 'copilot', args: ['--acp'], env: {} }, status: 'ready',
    lastError: null, lastProbedAt: null, auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
  };
  await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [subscription] } });
  expect(sent.find((message) => message.type === 'usage.backfill')).toMatchObject({ buckets: [{ runner: 'copilot' }] });
});

test('a failed wake backfill sends no final chunk, so the host keeps holding live turns back', async () => {
  const { session, sent, conn } = engine();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await session.receive({ type: 'lifecycle.wake', projectId: 'p1', usageWatermark: { lastTurnId: 0, alreadyCountedTurnIds: [] } });
  const prepare = vi.spyOn(conn, 'prepare').mockImplementation(() => { throw new Error('disk I/O error'); });
  await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [] } });
  prepare.mockRestore();
  expect(sent.filter((message) => message.type === 'usage.backfill')).toEqual([]);
  expect(logged).toHaveBeenCalledWith('relay-engine: backfilling token usage failed', expect.any(Error));
  logged.mockRestore();
});

const emptyPullReport = (generation: number) => ({ openPulls: [], pullPage: { generation, offset: 0, total: 0 } });

test('lifecycle.wake immediately emits sync.summary counting pending/running releases as active and only held or non-notYet awaiting_gate as releaseReady', async () => {
  const { session, conn, sent } = engine();
  conn.db.exec(`INSERT INTO releases (id, idempotency_key, title, target, state, data_json, created_at, updated_at, released_at) VALUES
    ('r-pending', 'k1', 'Pending', 'tag', 'pending', NULL, 1, 1, NULL),
    ('r-running', 'k2', 'Running', 'tag', 'running', '{}', 1, 1, NULL),
    ('r-gate-open', 'k3', 'Gate', 'tag', 'awaiting_gate', '{"notYet":false}', 1, 1, NULL),
    ('r-gate-invalid', 'k4', 'GateBadJson', 'tag', 'awaiting_gate', 'not-json', 1, 1, NULL),
    ('r-gate-null', 'k5', 'GateNull', 'tag', 'awaiting_gate', NULL, 1, 1, NULL),
    ('r-gate-deferred', 'k6', 'Deferred', 'tag', 'awaiting_gate', '{"notYet":true,"notYetNote":"Later"}', 1, 1, NULL),
    ('r-held', 'k7', 'Held', 'tag', 'held', NULL, 1, 1, NULL),
    ('r-released', 'k8', 'Released', 'tag', 'released', NULL, 1, 1, 10),
    ('r-closed-gate', 'k9', 'ClosedGate', 'tag', 'awaiting_gate', NULL, 1, 1, 10);`);
  // Only the open, active, standalone run is a running playbook.
  conn.db.exec(`INSERT INTO runs (id, release_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES
    ('p-active', NULL, 'o', '{}', 'active', 1, 1, NULL),
    ('p-waiting', NULL, 'o', '{}', 'waiting', 1, 1, NULL),
    ('p-ended', NULL, 'o', '{}', 'active', 1, 1, 10),
    ('p-release', 'r-running', 'o', '{}', 'active', 1, 1, NULL)`);

  await session.receive({ type: 'lifecycle.wake', projectId: 'p1', usageWatermark: { lastTurnId: 0, alreadyCountedTurnIds: [] } });

  expect(sent.filter((message) => message.type === 'sync.summary')).toEqual([
    { type: 'sync.summary', summary: { title: '', active: 3, queued: 0, releaseReady: 4, updatedAt: 42 }, ...emptyPullReport(1) },
  ]);
});

test('files.* serve the project\'s files over IPC, and a deletion settles the chat card that asked for it', async () => {
  const e = engine();
  const saved = await rpc(e, 'files.saveDoc', { title: 'House rules', summary: 'How we work', alwaysInclude: true, body: 'Be plain' });
  expect(saved).toMatchObject({ path: 'docs/house-rules.md', title: 'House rules', alwaysInclude: true });
  expect(await rpc(e, 'files.readDoc', { path: saved.path })).toMatchObject({ summary: 'How we work', body: 'Be plain' });
  expect((await rpc(e, 'files.list', { kind: 'doc' })).files.map((file) => file.path)).toEqual([saved.path]);

  e.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, is_primary_lead, state, created_at, updated_at)
    VALUES ('00000000-0000-4000-8000-000000000001', 'Reviewer', 'claude', 'Chat', 0, 'needs_user', 1, 1)`);
  const approval = { tool: 'files', action: 'delete', args: { paths: [saved.path] }, approveLabel: 'Delete file', bindings: [{ kind: 'file', id: saved.path }] };
  e.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000001', 'question:1', 1, 'question', ?, 1, 1)`)
    .run(JSON.stringify({ sessionUpdate: 'question', title: 'Delete?', questionKind: 'approval', state: 'open', answer: null, approval }));

  expect(await rpc(e, 'files.delete', { paths: [saved.path] })).toEqual({ deleted: [saved.path], detached: 0, freedBytes: saved.bytes });
  await new Promise(setImmediate);
  expect(JSON.parse((e.conn.prepare('SELECT payload_json AS p FROM items').get() as { p: string }).p)).toMatchObject({ state: 'settled', answer: 'Already deleted' });
  await expect(rpc(e, 'files.readDoc', { path: saved.path })).rejects.toThrow('no saved record');
});

test('an idle drain maintains and closes the database, and reports its summary last', async () => {
  let openAtClose: boolean | undefined;
  const wakes = { close: vi.fn(() => void (openAtClose = conn.db.isOpen)) };
  const { session, conn, dir, sent, closed } = engine(undefined, undefined, undefined, undefined, undefined, wakes);
  const roadmap = new RoadmapStore(conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Engine', position: 1 });
  roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'Drain', position: 1 });
  // A queued slice; active slices running, retrying (no hold, a due retry), held at a gate, for a decision, at the owner's
  // request, for quota and stopped: only unheld ones count as active.
  const holds = [null, null, 'waiting_owner', 'needs_decision', 'owner_requested', 'quota', 'stopped'];
  holds.forEach((_, i) => roadmap.addSlice({ id: `a${i}`, milestoneId: 'm1', title: 'Held', position: i + 2 }));
  conn.db.exec(`UPDATE slices SET state = 'queued' WHERE id = 's1'; UPDATE slices SET state = 'active' WHERE id <> 's1';
    INSERT INTO pipeline_runtime (slice_id, next_retry_at, updated_at) VALUES ('a1', 99, 1);
    ${holds.map((code, i) => code && `UPDATE slices SET hold_code = '${code}', hold_message = 'why', hold_since = 1 WHERE id = 'a${i}';`).join(' ')}`);
  const seen: string[] = [];
  const prepare = conn.prepare.bind(conn);
  Object.assign(conn, { prepare: (sql: string) => (seen.push(sql), prepare(sql)) });

  await Promise.all([session.receive({ type: 'lifecycle.drain', reason: 'idle' }), session.drain()]);

  expect(conn.db.isOpen).toBe(false);
  // Wakes are closed once, while the database is still open to be closed after them.
  expect(wakes.close).toHaveBeenCalledTimes(1);
  expect(openAtClose).toBe(true);
  expect(closed()).toBe(true);
  expect(sent.slice(-2)).toEqual([
    { type: 'sync.summary', summary: { title: '', active: 2, queued: 1, releaseReady: 0, updatedAt: 42 }, ...emptyPullReport(1) },
    { type: 'lifecycle.drained', schedule: { nextScheduleAt: null, hasPreviewTrigger: false } },
  ]);
  // Its counts each seek an index (running and queued slices through `slices_active`).
  const reopened = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const summary = seen.find((sql) => sql.includes('AS releaseReady')) ?? '';
  const allowScans = {
    releases: 'the release count, not the slice counts under test',
    runs: 'only the partial index of open runs, never run history (asserted below)',
  };
  await withinBudget(reopened.db, { maxQueries: 1, allowScans }, (db) => db.prepare(summary).get());
  const plan = reopened.db.prepare(`EXPLAIN QUERY PLAN ${summary}`).all().map((row) => String(row.detail));
  reopened.db.close();
  expect(plan).toContainEqual(expect.stringContaining('runs USING INDEX runs_open'));
  expect(plan.filter((detail) => detail.startsWith('SEARCH slices'))).toEqual([
    expect.stringContaining('USING COVERING INDEX slices_active'), expect.stringContaining('USING COVERING INDEX slices_active'),
  ]);
});

test('a lost final frame stops cleanup timers and leaves the pending wake recoverable on restart', async () => {
  vi.useFakeTimers();
  try {
    const { session, conn, blobs, dir, sent } = engine(undefined, 'lifecycle.drained');
    const events = new DomainEventsStore(conn, blobs);
    conn.transaction(() => {
      for (const [kind, listener, occurredAt] of [
        ['preview.unhealthy', 'trigger:preview_unhealthy', 125],
        ['baseline.failed', 'trigger:baseline_failed', 123],
        ['release.shipped', 'trigger:release_shipped', 124],
      ] as const) {
        events.record({ kind, subject: 'source', occurrence: '4', occurredAt, schemaVersion: 1, payload: {} },
          [{ listener, destination: 't', configRevision: 1 }]);
      }
    });
    const armed = vi.getTimerCount();
    await expect(session.receive({ type: 'lifecycle.shutdown' })).rejects.toThrow('Channel closed');
    expect([armed, vi.getTimerCount()]).toEqual([2, 0]);
    expect(sent.at(-1)?.type).toBe('sync.summary');
    const restarted = engine(undefined, undefined, undefined, undefined, dir);
    await restarted.session.receive({ type: 'lifecycle.drain', reason: 'idle' });
    expect(restarted.sent.at(-1)).toEqual({ type: 'lifecycle.drained', schedule: { nextScheduleAt: 123, hasPreviewTrigger: false } });
  } finally {
    vi.useRealTimers();
  }
});

test('shutdown stops new reviews before events finish delivering, and saves the wake time only after the review has stopped', async () => {
  const { dir, blobs } = engine();
  const conn = openProjectDatabase(join(dir, 'review.db'));
  const steps: string[] = [];
  let due: number | null = null;
  const sent: EngineToServer[] = [];
  const architecture = {
    get: vi.fn(), act: vi.fn(), railState: () => null, nextScheduleAt: () => due,
    fence: () => void steps.push('fence'),
    // The review saves where it stopped as it closes, which leaves work for the next start.
    close: async () => { await new Promise(setImmediate); steps.push(`closed, database open: ${conn.db.isOpen}`); due = 7; },
  };
  const events = { drain: async () => { steps.push('events'); await new Promise(setImmediate); steps.push('delivered'); } };
  const session = new EngineSession({ conn, blobs, version: '3.0.0', checkInFull: false, onClosed: () => undefined, send: message => sent.push(message), architecture, events });
  await session.receive({ type: 'lifecycle.drain', reason: 'idle' });
  expect(steps).toEqual(['fence', 'events', 'delivered', 'closed, database open: true']);
  expect(sent.at(-1)).toEqual({ type: 'lifecycle.drained', schedule: { nextScheduleAt: 7, hasPreviewTrigger: false } });
  expect(conn.db.isOpen).toBe(false);
});

test('accepting a review tells the host when to wake this project', async () => {
  vi.useFakeTimers();
  try {
    const { dir, blobs } = engine();
    const conn = openProjectDatabase(join(dir, 'wake.db'));
    let due: number | null = null;
    const sent: EngineToServer[] = [];
    const architecture = { get: vi.fn(), act: vi.fn(), railState: () => null, nextScheduleAt: () => due, fence: () => undefined, close: async () => undefined };
    const session = new EngineSession({ conn, blobs, version: '3.0.0', checkInFull: false, onClosed: () => undefined, send: message => sent.push(message), architecture });
    made.push({ remove: () => session.drain() });
    await vi.advanceTimersByTimeAsync(300);
    due = 9;
    conn.transaction(() => conn.changed('architecture_stage2_runs', 'run-1'));
    await vi.advanceTimersByTimeAsync(300);
    expect(sent.findLast(message => message.type === 'sync.triggers')).toMatchObject({ nextScheduleAt: 9 });
  } finally {
    vi.useRealTimers();
  }
});

test('a drain waits for an RPC still being answered and expires pending leases, then closes even with the IPC gone', async () => {
  let answer = (): void => undefined;
  const slow = (): Promise<{ milestones: [] }> => new Promise((resolve) => (answer = () => resolve({ milestones: [] })));
  const { session, conn, sent, closed } = engine({ 'roadmap.get': slow }, 'sync.summary');
  const lease = session.renewLease('lease-1', 'agent');
  const call = session.receive({ type: 'rpc.call', callId: 1, call: { name: 'roadmap.get', input: {} } });

  const drained = session.drain();
  await new Promise(setImmediate); // the drain has had every chance to run ahead of the call
  expect(conn.db.isOpen).toBe(true);
  answer();
  await call;

  await expect(drained).rejects.toThrow('Channel closed');
  expect(await lease).toBe('expired');
  expect(sent.map((message) => message.type)).toEqual(['lifecycle.ready', 'lease.renew', 'rpc.answer', 'sync.inbox']);
  expect(conn.db.isOpen).toBe(false);
  expect(closed()).toBe(true);
});

test("the owner's carry-on reaches the engine, naming the subscription it is for", async () => {
  const carried: (string | undefined)[] = [];
  const { session } = engine({}, undefined, undefined, (id) => carried.push(id));
  await session.receive({ type: 'quota.carryOn', subscriptionId: 'claude-work' });
  await session.receive({ type: 'quota.carryOn' });
  expect(carried).toEqual(['claude-work', undefined]);
});

function lastRequest(sent: readonly { type: string; requestId?: string }[], type: 'lease.request' | 'lease.renew'): string {
  const msg = sent.at(-1);
  if (msg?.type !== type || !msg.requestId) throw new Error(`expected ${type}`);
  return msg.requestId;
}

test('withLease acquires, renews, re-acquires after lease.deny on renewal, and releases on finish', async () => {
  vi.useFakeTimers();
  try {
    const { session, sent } = engine();
    let releaseWork = (): void => undefined;
    const work = new Promise<string>((resolve) => (releaseWork = () => resolve('done')));
    const running = withLease(session, 'agent', 'run-1', () => work, undefined, { renewMs: 1_000 });

    await session.receive({ type: 'lease.grant', requestId: lastRequest(sent, 'lease.request'), leaseId: 'agent:1' });

    // Renewal is denied (expired) -> first re-acquire transiently denied (memory) -> next tick retries and succeeds.
    await vi.advanceTimersByTimeAsync(1_000);
    await session.receive({ type: 'lease.deny', requestId: lastRequest(sent, 'lease.renew'), reason: 'expired' });
    await Promise.resolve();
    const req2 = lastRequest(sent, 'lease.request');
    await session.receive({ type: 'lease.deny', requestId: req2, reason: 'memory' });
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(1_000);
    const req2b = lastRequest(sent, 'lease.request');
    expect(req2b).not.toBe(req2);
    await session.receive({ type: 'lease.grant', requestId: req2b, leaseId: 'agent:2' });

    // Renewal denied again and work finishes while re-acquire is still pending -> pending re-acquire is aborted and late grant released.
    await vi.advanceTimersByTimeAsync(1_000);
    await session.receive({ type: 'lease.deny', requestId: lastRequest(sent, 'lease.renew'), reason: 'expired' });
    await Promise.resolve();
    const reqPending = lastRequest(sent, 'lease.request');
    expect(reqPending).not.toBe(req2b);

    releaseWork();
    expect(await running).toBe('done');
    await session.receive({ type: 'lease.grant', requestId: reqPending, leaseId: 'agent:late-reacquire' });
    expect(sent.at(-1)).toEqual({ type: 'lease.release', leaseId: 'agent:late-reacquire' });

    // Aborting while waiting for a grant releases any late grant so no slot leaks.
    const ac = new AbortController();
    const aborted = session.requestLease('test', 'run-2', ac.signal);
    const req3 = lastRequest(sent, 'lease.request');
    ac.abort();
    expect(await aborted).toEqual({ granted: false, reason: 'expired' });
    await session.receive({ type: 'lease.grant', requestId: req3, leaseId: 'test:late' });
    expect(sent.at(-1)).toEqual({ type: 'lease.release', leaseId: 'test:late' });
  } finally {
    vi.useRealTimers();
  }
});

test('EngineSession emits a debounced sync.summary on slice, release and run changes', async () => {
  vi.useFakeTimers();
  try {
    const { conn, sent } = engine();
    const roadmap = new RoadmapStore(conn, () => 1);
    roadmap.addMilestone({ id: 'm1', title: 'M1', position: 1 });
    roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'S1', position: 1 });
    conn.transaction(() => {
      conn.db.exec("UPDATE slices SET state = 'queued' WHERE id = 's1'");
      conn.changed('slices', 's1');
    });
    expect(sent.filter((m) => m.type === 'sync.summary')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    const summaries = sent.filter((m) => m.type === 'sync.summary');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toEqual({ type: 'sync.summary', summary: { title: '', active: 0, queued: 1, releaseReady: 0, updatedAt: 42 }, ...emptyPullReport(1) });
    conn.transaction(() => {
      conn.db.exec("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('p1', 'o', '{}', 'active', 1, 1)");
      conn.changed('runs', 'p1');
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(sent.filter((m) => m.type === 'sync.summary').at(-1)).toMatchObject({ summary: { active: 1 } });

    // Open slice and milestone pull requests ride the summary so the host can keep watching them while this engine sleeps.
    conn.transaction(() => {
      conn.db.exec(`UPDATE slices SET pr_state = 'open', pr_number = 7, pr_url = 'https://github.com/o/r/pull/7', delivery_branch = 'relay/s1', pr_pushed_sha = 'abc' WHERE id = 's1';
        UPDATE milestones SET pr_state = 'open', pr_number = 8, pr_url = 'https://github.com/o/r/pull/8', branch_name = 'relay/m1' WHERE id = 'm1'`);
      conn.changed('milestones', 'm1');
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(sent.filter((m) => m.type === 'sync.summary').at(-1)).toMatchObject({
      openPulls: [
        { prKind: 'slice', localId: 's1', prNumber: 7, repo: 'o/r', title: 'S1', url: 'https://github.com/o/r/pull/7', branch: 'relay/s1', headSha: 'abc' },
        { prKind: 'milestone', localId: 'm1', prNumber: 8, repo: 'o/r', title: 'M1', branch: 'relay/m1', headSha: null },
      ],
    });

    // Alerts switched off: the empty list is how the host learns to stop watching.
    conn.transaction(() => {
      conn.db.exec('UPDATE project_settings SET github_pr_alerts = 0 WHERE id = 1');
      conn.changed('project_settings', 1);
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(sent.filter((m) => m.type === 'sync.summary').at(-1)).toMatchObject({ githubRepo: null, ...emptyPullReport(4) });

    // A fix slice linked to an open pull request is never reported as a second owner of it.
    conn.transaction(() => {
      conn.db.exec(`UPDATE project_settings SET github_pr_alerts = 1 WHERE id = 1;
        INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, pr_number, pr_branch, updated_at)
        VALUES ('l1', 'github', 'o/r', 'pr_fix', 'pr:7:github_ci', '#7', 'https://github.com/o/r/pull/7', 'PR', 's1', 7, 'relay/s1', 1)`);
      conn.changed('project_settings', 1);
    });
    await vi.advanceTimersByTimeAsync(300);
    expect((sent.filter((m) => m.type === 'sync.summary').at(-1) as { openPulls: readonly { prKind: string }[] }).openPulls.map((p) => p.prKind)).toEqual(['milestone']);
  } finally {
    vi.useRealTimers();
  }
});

test('sync.summary reports the watched repository only while alerts are on, none when off or not GitHub, and omits it when unreadable', async () => {
  vi.useFakeTimers();
  try {
    const frames = async (repo: string | null | undefined, alerts: 0 | 1): Promise<EngineToServer[]> => {
      const { conn, sent } = engine({}, undefined, undefined, undefined, undefined, undefined, undefined, repo);
      conn.transaction(() => {
        conn.db.exec(`UPDATE project_settings SET github_pr_alerts = ${alerts} WHERE id = 1`);
        conn.changed('project_settings', 1);
      });
      await vi.advanceTimersByTimeAsync(300);
      return sent.filter((m) => m.type === 'sync.summary');
    };
    expect((await frames('o/r', 1)).at(-1)).toMatchObject({ githubRepo: 'o/r' });
    expect((await frames('o/r', 0)).at(-1)).toMatchObject({ githubRepo: null });
    expect((await frames(null, 1)).at(-1)).toMatchObject({ githubRepo: null });
    expect((await frames(undefined, 1)).at(-1)).not.toHaveProperty('githubRepo');
    expect((await frames(undefined, 0)).at(-1)).toMatchObject({ githubRepo: null });
  } finally {
    vi.useRealTimers();
  }
});

test('EngineSession emits architectureEnabled: true on sync.summary only when enabled and re-syncs on project_settings changes', async () => {
  vi.useFakeTimers();
  try {
    const { conn, sent } = engine();
    conn.transaction(() => {
      conn.db.exec('UPDATE project_settings SET architecture_enabled = 1 WHERE id = 1');
      conn.changed('project_settings', 1);
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(sent.filter((m) => m.type === 'sync.summary').at(-1)).toEqual({
      type: 'sync.summary',
      summary: { title: '', active: 0, queued: 0, releaseReady: 0, updatedAt: 42, architectureEnabled: true },
      ...emptyPullReport(1),
    });
    conn.transaction(() => {
      conn.db.exec('UPDATE project_settings SET architecture_enabled = 0 WHERE id = 1');
      conn.changed('project_settings', 1);
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(sent.filter((m) => m.type === 'sync.summary').at(-1)).toEqual({
      type: 'sync.summary',
      summary: { title: '', active: 0, queued: 0, releaseReady: 0, updatedAt: 42 },
      ...emptyPullReport(2),
    });
  } finally {
    vi.useRealTimers();
  }
});

test('withLease hands its work the lease, the budget granted with it and how long it waited; without a client, none', async () => {
  const { session, sent } = engine();
  const budget = { cpuCores: 2, cpuSet: '0-1', nice: 5, ioniceClass: 'idle', hostLoad1m: 1, hostCpuPercent: 20, pressure: 'normal' } as const;
  const running = withLease(session, 'test', 'run-1', (grant) => Promise.resolve(grant));
  await session.receive({ type: 'lease.grant', requestId: lastRequest(sent, 'lease.request'), leaseId: 'test:1', resourceBudget: budget });
  const grant = await running;
  expect(grant).toMatchObject({ leaseId: 'test:1', budget });
  expect(grant.waitMs).toBeGreaterThanOrEqual(0);
  expect(sent.at(-1)).toEqual({ type: 'lease.release', leaseId: 'test:1' });

  const bare = withLease(session, 'agent', 'run-2', (given) => Promise.resolve(given));
  await session.receive({ type: 'lease.grant', requestId: lastRequest(sent, 'lease.request'), leaseId: 'agent:1' });
  expect(await bare).toMatchObject({ leaseId: 'agent:1', budget: undefined });
  expect(await withLease(undefined, 'test', 'run-3', (given) => Promise.resolve(given))).toEqual({ leaseId: null, budget: undefined, waitMs: 0 });
});

test.each([
  ['a denial', 'Lost agent lease (expired)'],
  ['a failed send', 'Lost agent lease (renewal failed)'],
  ['no reply in 15s', 'Lost agent lease (renewal timed out)'],
] as const)('a strict lease aborts its work on %s, never re-acquires, and releases a late grant', async (how, message) => {
  vi.useFakeTimers();
  try {
    const { session, sent } = engine();
    let signal: AbortSignal | undefined;
    let finish = (): void => undefined;
    const running = withLease(session, 'agent', 'run-1', ({ lost }) => {
      signal = lost;
      return new Promise<string>((resolve) => (finish = () => resolve('ignored the loss')));
    }, undefined, { strict: true });
    const rejected = expect(running).rejects.toThrow(message);
    await session.receive({ type: 'lease.grant', requestId: lastRequest(sent, 'lease.request'), leaseId: 'agent:1' });
    if (how === 'a failed send') vi.spyOn(session, 'renewLease').mockRejectedValueOnce(new Error('Channel closed'));

    await vi.advanceTimersByTimeAsync(30_000);
    const renew = how === 'a failed send' ? undefined : lastRequest(sent, 'lease.renew');
    if (how === 'a denial') await session.receive({ type: 'lease.deny', requestId: renew!, reason: 'expired' });
    if (how === 'no reply in 15s') {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(signal?.aborted).toBe(true);
    if (how === 'no reply in 15s') {
      await session.receive({ type: 'lease.grant', requestId: renew!, leaseId: 'agent:1' });
      expect(sent.at(-1)).toEqual({ type: 'lease.release', leaseId: 'agent:1' });
    }

    const before = sent.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent.slice(before).filter(({ type }) => type.startsWith('lease.'))).toEqual([]);
    finish();
    await rejected;
    expect(sent.at(-1)).toEqual({ type: 'lease.release', leaseId: 'agent:1' });
  } finally {
    vi.useRealTimers();
  }
});

test('a strict lease whose work finishes mid-renewal keeps the result and releases the late grant', async () => {
  vi.useFakeTimers();
  try {
    const { session, sent } = engine();
    let finish = (): void => undefined;
    const running = withLease(session, 'agent', 'run-1', () => new Promise<string>((resolve) => (finish = () => resolve('done'))), undefined, { strict: true });
    await session.receive({ type: 'lease.grant', requestId: lastRequest(sent, 'lease.request'), leaseId: 'agent:1' });
    await vi.advanceTimersByTimeAsync(30_000);
    const renew = lastRequest(sent, 'lease.renew');
    finish();
    expect(await running).toBe('done');
    const before = sent.length;
    await session.receive({ type: 'lease.grant', requestId: renew, leaseId: 'agent:1' });
    expect(sent.slice(before)).toEqual([{ type: 'lease.release', leaseId: 'agent:1' }]);
  } finally {
    vi.useRealTimers();
  }
});

/** A slice in the canonical id form the RPCs check. */
const S1 = '00000000-0000-4000-8000-0000000000f1' as SliceId;

/** An open approval card in chat `sessionId` that removes slice `S1`; answers its item id. */
function removeSliceCard(conn: ReturnType<typeof openProjectDatabase>, sessionId: string): number {
  const approval = { tool: 'slice', action: 'remove', args: { sliceId: S1 }, approveLabel: 'Remove slice', bindings: [{ kind: 'slice', id: S1 }] };
  const payload = {
    title: 'Remove slice "Board"?', questionKind: 'approval', state: 'open', answer: null,
    options: [{ id: '1', label: 'Remove slice' }, { id: '2', label: 'Cancel' }], binding: approval.bindings[0], approval,
  };
  return Number(conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, 'question:1', 1, 'question', ?2, 10, 10)`).run(sessionId, JSON.stringify(payload)).lastInsertRowid);
}

function waitingChat(conn: ReturnType<typeof openProjectDatabase>, id: string): SessionId {
  conn.prepare(`INSERT INTO sessions (id, agent_name, runner_kind, title, is_primary_lead, state, created_at, updated_at)
    VALUES (?, 'Reviewer', 'claude', ?, 0, 'needs_user', 1, 1)`).run(id, id);
  return id as SessionId;
}

const cardOf = (conn: ReturnType<typeof openProjectDatabase>, id: number) =>
  JSON.parse((conn.prepare('SELECT payload_json AS p FROM items WHERE id = ?').get(id) as { p: string }).p) as { state: string; answer: string; approval: { settledAt?: number } };

test('removing a slice outside chat settles the duplicate card in chat B live (stream patch) and leaves chat A\'s clicked card to its approval', async () => {
  const { session, conn, sent } = engine();
  const roadmap = new RoadmapStore(conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Views', position: 1 });
  roadmap.addSlice({ id: S1, milestoneId: 'm1', title: 'Board', position: 1 });
  const [chatA, chatB] = [waitingChat(conn, '00000000-0000-4000-8000-00000000000a'), waitingChat(conn, '00000000-0000-4000-8000-00000000000b')];
  const [clicked, duplicate] = [removeSliceCard(conn, chatA), removeSliceCard(conn, chatB)];
  await rpc({ session, sent }, 'chat.send', { kind: 'answer', sessionId: chatA, answers: { 'Remove slice "Board"?': 'Remove slice' } });
  await session.receive({ type: 'stream.sub', subId: 'b', stream: { name: 'chat', projectId: 'p1', sessionId: chatB } });
  await new Promise(setImmediate);
  sent.length = 0;

  await rpc({ session, sent }, 'roadmap.remove', { target: 'slice', sliceId: S1 });
  await new Promise(setImmediate);

  expect(cardOf(conn, clicked)).toMatchObject({ state: 'answered', approval: {} });
  expect(cardOf(conn, clicked).approval.settledAt).toBeUndefined();
  expect(cardOf(conn, duplicate)).toMatchObject({ state: 'settled', answer: 'Already removed', approval: { settledAt: 42 } });
  const delta = sent.find((message) => message.type === 'stream.delta' && message.subId === 'b');
  expect(delta).toMatchObject({ stream: { chunk: { items: [expect.objectContaining({ id: duplicate, kind: 'question', state: 'settled', binding: { kind: 'slice', id: S1 } })] } } });
});

test('a restarted engine settles a legacy standalone-agent card as retired and cards left stale while it was cold', async () => {
  const first = engine();
  const roadmap = new RoadmapStore(first.conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Views', position: 1 });
  roadmap.addSlice({ id: S1, milestoneId: 'm1', title: 'Board', position: 1 });
  const chat = waitingChat(first.conn, '00000000-0000-4000-8000-00000000000c');
  const agentCard = removeSliceCard(first.conn, chat);
  first.conn.prepare(`UPDATE items SET payload_json = json_set(payload_json, '$.approval', json(?)) WHERE id = ?`)
    .run(JSON.stringify({ tool: 'agent', action: 'remove', args: { names: ['Scout'] }, approveLabel: 'Remove agents', bindings: [{ kind: 'agent', id: 'Scout' }] }), agentCard);
  // Cold: the slice goes with no engine listening, and both cards are still open when the next engine starts.
  const stale = Number(first.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    SELECT session_id, 'question:2', 2, kind, json_set(payload_json, '$.state', 'open', '$.approval', json(?)), 10, 10 FROM items WHERE id = ?`)
    .run(JSON.stringify({ tool: 'slice', action: 'remove', args: { sliceId: S1 }, approveLabel: 'Remove slice', bindings: [{ kind: 'slice', id: S1 }] }), agentCard).lastInsertRowid);
  first.conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(chat);
  await first.session.drain();
  const cold = openProjectDatabase(join(first.dir, 'project.db'), () => 1);
  cold.db.exec(`DELETE FROM slices WHERE id = '${S1}'`);
  cold.db.close();

  const second = testEngine(undefined, undefined, undefined, undefined, first.dir);
  made.push(second);
  await new Promise(setImmediate);
  expect(cardOf(second.conn, agentCard)).toMatchObject({ state: 'settled', answer: 'Standalone agents were retired' });
  expect(cardOf(second.conn, stale)).toMatchObject({ state: 'settled', answer: 'Already removed' });
  expect(second.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(chat)).toEqual({ state: 'idle' });
});

test('the Inbox head is reported on wake, within 250 ms under sustained writes, and last on a clean drain, snoozed rows included', async () => {
  vi.useFakeTimers();
  const { session, conn, sent } = engine();
  const heads = () => sent.flatMap((message) => (message.type === 'sync.inbox' ? [message.head] : []));
  await session.receive({ type: 'lifecycle.wake', projectId: 'p1' });
  expect(heads()).toEqual([{ items: [], counts: { high: 0 } }]);

  const roadmap = new RoadmapStore(conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Engine', position: 1 });
  const hold = (id: string, position: number): void => {
    roadmap.addSlice({ id, milestoneId: 'm1', title: id, position });
    conn.db.exec(`UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'why', hold_since = ${position} WHERE id = '${id}'`);
    conn.transaction(() => conn.changed('slices', id));
  };
  conn.db.exec(`INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('slice', 'later', 'waiting_owner:1', 1000)`);
  hold('later', 1);
  // a write every 100 ms never leaves 250 ms of quiet
  for (let position = 2; position <= 4; position += 1) {
    await vi.advanceTimersByTimeAsync(100);
    hold(`s${position}`, position);
  }
  expect(heads()).toHaveLength(2);

  vi.useRealTimers();
  await session.drain();
  expect(sent.slice(-3).map((message) => message.type)).toEqual(['sync.inbox', 'sync.summary', 'lifecycle.drained']);
  const last = heads().at(-1);
  expect(last?.counts).toEqual({ high: 3 });
  expect(last?.items.map((item) => [item.entityId, item.snoozedUntil])).toEqual([['s4', null], ['s3', null], ['s2', null], ['later', 1000]]);
});

test('a stalled host has one Inbox head in flight and only the newest waiting, and the drain closes after the last has flushed', async () => {
  vi.useFakeTimers();
  const { dir, blobs } = engine();
  const conn = openProjectDatabase(join(dir, 'stalled.db'), () => 1);
  const heads: (string | undefined)[] = [];
  const final: EngineToServer[] = [];
  const flushes: (() => void)[] = [];
  const onClosed = vi.fn();
  const session = new EngineSession({
    conn, blobs, version: '3.0.0', onClosed, now: () => 42, send: () => undefined,
    sendFlushed: (message: EngineToServer) => new Promise((resolve) => {
      if (message.type === 'sync.inbox') heads.push(message.head.items[0]?.entityId);
      else final.push(message);
      flushes.push(resolve);
    }),
  });
  const roadmap = new RoadmapStore(conn, () => 1);
  roadmap.addMilestone({ id: 'm1', title: 'Engine', position: 1 });
  const hold = (position: number): void => {
    roadmap.addSlice({ id: `s${position}`, milestoneId: 'm1', title: 'Held', position });
    conn.db.exec(`UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'why', hold_since = ${position} WHERE id = 's${position}'`);
    conn.transaction(() => conn.changed('slices', `s${position}`));
  };
  await session.receive({ type: 'lifecycle.wake', projectId: 'p1' });
  for (const position of [1, 2, 3]) {
    hold(position);
    await vi.advanceTimersByTimeAsync(250);
  }
  expect(heads).toEqual([undefined]);

  flushes[0]!();
  await vi.advanceTimersByTimeAsync(0);
  expect(heads).toEqual([undefined, 's3']);

  hold(4);
  const drained = session.receive({ type: 'lifecycle.shutdown' });
  await vi.advanceTimersByTimeAsync(0);
  expect(conn.db.isOpen).toBe(false);
  expect([heads.length, onClosed.mock.calls.length]).toEqual([2, 0]);
  flushes[1]!();
  await vi.advanceTimersByTimeAsync(0);
  expect(heads).toEqual([undefined, 's3', 's4']);
  expect(final).toEqual([]);
  flushes[2]!();
  await vi.advanceTimersByTimeAsync(0);
  expect(final).toEqual([{ type: 'lifecycle.drained', schedule: { nextScheduleAt: null, hasPreviewTrigger: false } }]);
  expect(onClosed).not.toHaveBeenCalled();
  flushes[3]!();
  await drained;
  vi.useRealTimers();
  expect(onClosed).toHaveBeenCalledTimes(1);
});

test('a slot on a remote worker is strict: the server cancelling it aborts the work, which never re-acquires', async () => {
  const { session, sent } = engine();
  let signal: AbortSignal | undefined;
  let workerId: string | undefined;
  let finish = (): void => undefined;
  const running = withLease(session, 'agent', 'run-1', (grant) => {
    ({ lost: signal, workerId } = grant);
    return new Promise<void>((resolve) => (finish = resolve));
  }, undefined, { remote: 'codex' });
  const rejected = expect(running).rejects.toThrow('Lost agent lease (its worker is gone)');
  expect(sent.at(-1)).toMatchObject({ type: 'lease.request', remoteTool: 'codex' });
  await session.receive({ type: 'lease.grant', requestId: lastRequest(sent, 'lease.request'), leaseId: 'agent:1', workerId: 'w1' });
  await Promise.resolve();
  expect([workerId, signal?.aborted]).toEqual(['w1', false]);

  await session.receive({ type: 'lease.cancel', leaseId: 'agent:1' });
  expect(signal?.aborted).toBe(true);
  finish();
  await rejected;
  expect(sent.filter(({ type }) => type === 'lease.request')).toHaveLength(1);
});

describe('open pull request sync', () => {
  test('paged-101-pr-sync counts only watchable links and restarts from the first key on drain', async () => {
    const { conn, session, sent, remove } = testEngine();
    try {
      conn.db.exec(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < 103)
      INSERT INTO slices(id, title, position, created_at, updated_at, pr_state, pr_number, pr_url, delivery_branch)
      SELECT 's'||n, 'PR '||n, n, 1, 1, 'open', n,
        CASE WHEN n = 2 THEN 'invalid' ELSE 'https://github.com/o/r/pull/'||n END,
        CASE WHEN n = 3 THEN '' ELSE 'b'||n END FROM numbers`);
      await session.receive({ type: 'lifecycle.wake', projectId: 'p1' });
      await session.drain();
      const frames = sent.map(frame => engineToServer.parse(frame)).filter(frame => frame.type === 'sync.summary');
      expect(frames.map(frame => frame.pullPage)).toEqual([
        { generation: 1, offset: 0, total: 101 }, { generation: 1, offset: 100, total: 101 },
        { generation: 2, offset: 0, total: 101 }, { generation: 2, offset: 100, total: 101 },
      ]);
      expect(frames.slice(0, 2).flatMap(frame => frame.openPulls?.map(p => p.prNumber))).toEqual([1, ...Array.from({ length: 100 }, (_, i) => i + 4)]);
    } finally {
      await remove();
    }
  });
});
