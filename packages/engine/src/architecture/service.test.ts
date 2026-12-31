import { RPC_CATALOG, type AuditProgress } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, openProjectDatabase } from '@relay-v3/storage';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { CAPTURED, mockRunner } from '../acp/fixture';
import * as dialects from '../dialects/registry';
import { listeners } from '../events/listeners';
import { commit, tempRepo } from '../git/fixture';
import { dispatchPending, knownWindow } from '../pipeline/assembled.fixture';
import { host, OPUS } from '../routing/fixture';
import { readAuditSchedule } from './audit-store';
import { ArchitectureService, architectureHandlers, type ArchitectureServiceOptions } from './service';

const owner = { actor: 'owner', trusted: true };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

const bundle = mkdtempSync(join(tmpdir(), 'relay-arch-worker-'));
const workerUrl = pathToFileURL(join(bundle, 'scan.mjs'));
beforeAll(() => build({ entryPoints: ['packages/engine/src/architecture/scan-worker.ts'], outfile: join(bundle, 'scan.mjs'), bundle: true, platform: 'node', format: 'esm' }));
afterAll(() => rmSync(bundle, { recursive: true, force: true }));

const FILES = {
  'core/ledger.ts': 'export function total() { return 1; }',
  'api/orders.ts': 'import { total } from "../core/ledger"; import * as store from "vault"; total(); store.save("order", 1);',
  'jobs/report.ts': 'import { total } from "../core/ledger"; import * as store from "vault"; total(); store.save("report", 2);',
};

function fixture(options: Partial<ArchitectureServiceOptions> = {}) {
  const { root, repo, cleanup } = tempRepo();
  const conn = openProjectDatabase(join(root, 'project.db'), () => 1);
  const blobs = new BlobStore(join(root, 'blobs'));
  const pin = commit(repo, FILES);
  let now = 1_000_000;
  const create = () => new ArchitectureService({
    conn, blobs, projectDir: root, repoDir: repo, recordsDir: join(root, 'records'), readHost: async () => ({ rev: 0, rows: [] }), workerUrl,
    snapshots: () => ({ config: null, workflows: null, quota: null }),
    strictLease: async (work) => work({ leaseId: 'lease-1', budget: undefined, waitMs: 0, lost: new AbortController().signal }),
    now: () => now, ...options,
  });
  const service = create();
  cleanups.push(async () => {
    await service.close();
    conn.db.close();
    cleanup();
  });
  const progress = (of = service) => of.head().progress!;
  const until = (state: AuditProgress['state'], of = service) => vi.waitFor(() => expect(`${progress(of).state} ${progress(of).reason ?? ''}`).toMatch(state), { timeout: 5_000, interval: 10 });
  const enable = async (afterMilestone = false) => (await service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone }, owner)).head.configRev;
  const run = async (rev: number) => {
    const reply = await service.act({ op: 'run', expectedRev: rev }, owner);
    if (reply.op !== 'run') throw new Error('unexpected op');
    return reply.result;
  };
  return { root, repo, conn, blobs, pin, service, create, progress, until, enable, run, advance: (ms: number) => { now += ms; } };
}

type Asked = { areaId: string; rangeId: string; questions: { id: string; subject?: { type: string; id: string }; responsibilityId: string; anchorId: string;
  decisions: { witnessId: string; operationId: string; condition: string; outcome: string; delegateId: string | null }[];
  required: { id: string }[]; operations: { id: string }[] }[] };

/** Answers each request the way a careful model would: two different ways to save are one real issue, all else is clear. */
function careful(prompt: string) {
  const { areaId, rangeId, questions } = JSON.parse(prompt) as Asked;
  return JSON.stringify({ areaId, rangeId, complete: true, results: questions.map(q => {
    const own = q.decisions.filter(d => !d.delegateId);
    const conflict = q.subject?.type === 'concern' && own.length > 1 && own.every(d => d.operationId === own[0]!.operationId);
    const witnessIds = [...q.required, ...q.operations].map(w => w.id);
    return { questionId: q.id, outcome: conflict ? 'issue' : 'clear', witnessIds, contraryIds: [], decisions: [],
      ...(q.subject && { annotation: q.subject.type === 'module' ? { subject: q.subject, label: 'Part', role: 'Does one job for the project.', layerId: 'core', witnessIds: [q.required[0]!.id] } : null }),
      claims: conflict ? [{ kind: 'Duplicate logic', responsibilityId: q.responsibilityId, anchorId: q.anchorId, witnessIds, contraryIds: [],
        title: 'Two parts save records differently', problem: 'Orders and reports are saved in different ways, so one can be lost.',
        howToFix: 'Move saving into one shared place.', verify: 'Save an order and a report and check both.', canonicalHome: 'Record saving',
        preserve: 'Keep both kinds of record.', counterEvidence: 'Both reach the same store.' }] : [] };
  }) });
}

/** A reviewer that is allowed to run, answering through the real isolated session. */
function reviewing(answer: (prompt: string) => string | Promise<never> = careful) {
  const agentInfo = { name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent', version: '0.113.0' };
  const availability = host([OPUS]);
  const subscriptions = availability.subscriptions.map(s => ({ ...s, launch: { ...s.launch, command: 'claude-agent-acp' } }));
  const claude = dialects.dialectFor('claude');
  vi.spyOn(dialects, 'dialectFor').mockReturnValue({ ...claude, isolatedNoTools: {
    command: 'claude-agent-acp', agentName: agentInfo.name, version: agentInfo.version, authKeys: [], meta: { disableBuiltInTools: true },
  } });
  const prompts: string[] = [];
  const options: Partial<ArchitectureServiceOptions> = {
    snapshots: () => ({ workflows: availability, quota: { subscriptions }, config: { settings: { leadDefault: OPUS, architectureModel: OPUS } } }),
    spawn: () => {
      const runner = mockRunner(12345, {
        notification: () => undefined,
        async request(method, params) {
          if (method === 'initialize') return { agentInfo };
          if (method === 'session/new') return { sessionId: 'private-thread', configOptions: [{ id: 'model', category: 'model' }] };
          if (method !== 'session/prompt') return {};
          const prompt = (params as { prompt: [{ text: string }] }).prompt[0].text;
          prompts.push(prompt);
          runner.peer.notify('session/update', { sessionId: 'private-thread', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: await answer(prompt) } } });
          return CAPTURED.claude.promptResult;
        },
      });
      return runner.child;
    },
  };
  return { options, prompts };
}

test('summary works while disabled and configure enforces revision and invariant checks', async () => {
  const { service, conn } = fixture();
  const handlers = architectureHandlers(service);
  const initial = await handlers['architecture.get']({ op: 'summary' });
  expect(RPC_CATALOG['architecture.get'].output.parse(initial)).toEqual(initial);
  expect(initial.head).toMatchObject({ enabled: false, afterMilestone: false, commitSha: null, scannedAt: null });
  expect(readAuditSchedule(conn)).toBeNull();
  await expect(service.act({ op: 'configure', expectedRev: 0, enabled: false, afterMilestone: true }, owner)).rejects.toThrow();
  await expect(service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone: true }, { actor: 'worker', trusted: false })).rejects.toThrow('forbidden');
  const saved = await service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone: true }, owner);
  expect(saved.head).toMatchObject({ enabled: true, afterMilestone: true });
  expect(readAuditSchedule(conn)).toMatchObject({ afterMilestone: true, active: true, lastCompleteRunId: null });
  await expect(service.act({ op: 'configure', expectedRev: 0, enabled: false, afterMilestone: false }, owner)).rejects.toThrow('stale_config');
});

test('a run scans the saved commit, publishes a readable map with real facts, and says why the review cannot go on', async () => {
  const f = fixture();
  const { service, conn } = f;
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'idle', 1, 1)").run();
  const rev = await f.enable();
  service.start();
  const { runId, joined } = await f.run(rev);
  expect(joined).toBe(false);
  // No model is approved here, so the free part finishes and the paid part asks for one.
  await f.until('paused');
  expect(f.progress()).toMatchObject({ runId, reason: 'model_unavailable', canResume: true, mayHaveSpent: false, starts: 0, commitSha: f.pin });
  const head = service.head();
  expect(head).toMatchObject({ mapRunId: runId, commitSha: f.pin, scannedAt: 1_000_000, lastCompleteRunId: null,
    counts: { issues: 0, boundaryBreaks: null, uncoveredFolders: null },
    coverage: { inventory: { state: 'complete', unresolved: 0 }, references: { state: 'complete' }, rules: { state: 'unknown' } } });
  const { snapshot } = head;
  const map = await service.get({ op: 'map', snapshot, scopeId: null, focusId: null });
  if (map.op !== 'map') throw new Error('unexpected op');
  expect(map.data.nodes.map(n => n.label)).toEqual(expect.arrayContaining(['API', 'Core', 'Jobs']));
  expect(map.data.edges.length).toBeGreaterThan(0);
  const arrow = map.data.edges[0]!;
  const members = await service.get({ op: 'edges', snapshot, bundleId: arrow.id, projection: 'direct' });
  expect(members.op === 'edges' && members.data.total).toBe(arrow.memberCount);
  const facts = await service.get({ op: 'facts', snapshot, group: 'reference' });
  if (facts.op !== 'facts') throw new Error('unexpected op');
  expect(facts.data.items.flatMap(i => i.where.items)[0]).toMatchObject({ source: 'git', commitSha: f.pin, snippet: expect.stringMatching(/ledger|total/) });
  // The chat that started it sees the same outcome, and nothing is left counting as background work.
  const card = conn.prepare("SELECT payload_json AS payload FROM items WHERE item_key = ?").get('architecture:' + runId) as { payload: string };
  expect(JSON.parse(card.payload)).toMatchObject({ state: 'paused' });
  expect(conn.prepare('SELECT * FROM lead_background').all()).toEqual([]);
  expect([service.railState(), service.nextScheduleAt()]).toEqual([null, null]);

  // The same commit is resumed, not paid for again. A newer commit gets its own map.
  expect(await f.run(rev)).toEqual({ runId, state: 'paused', joined: true });
  const moved = commit(f.repo, { 'core/extra.ts': 'export const extra = 1;' });
  const next = await f.run(rev);
  expect(next).toMatchObject({ joined: false });
  await f.until('paused');
  expect(service.head()).toMatchObject({ mapRunId: next.runId, commitSha: moved });
});

test('approved owners add real boundary counts, and arrows inside a folder open their own references', async () => {
  const f = fixture();
  f.conn.db.exec(`UPDATE project_settings SET owners_configured = 1, owners_rev = 1, owners_base = '${f.pin}';
    INSERT INTO code_owners (position, id, job, paths_json, protected_json, pure_roots_json)
    VALUES (0, 'ledger', 'Ledger', '["core/"]', '[{"pattern":"store.save(","current":2,"ceiling":2}]', '[]')`);
  const rev = await f.enable();
  f.service.start();
  await f.run(rev);
  await f.until('paused');
  const head = f.service.head();
  expect(head.counts).toMatchObject({ boundaryBreaks: 2, uncoveredFolders: 2 });
  expect(head.coverage.rules).toMatchObject({ state: 'complete', checked: 1 });
  const breaks = await f.service.get({ op: 'edges', snapshot: head.snapshot, violation: 'bypass', projection: 'direct' });
  expect(breaks.op === 'edges' && breaks.data.items.reduce((n, e) => n + e.siteCount, 0)).toBe(2);
  const open = await f.service.get({ op: 'modules', snapshot: head.snapshot, uncovered: true });
  expect(open.op === 'modules' && open.data.total).toBe(2);
});

test('a full review saves verified issues, finishes once, and reuses its answers when nothing changed', async () => {
  const { options, prompts } = reviewing();
  const f = fixture(options);
  knownWindow(f.conn);
  const rev = await f.enable();
  f.service.start();
  const { runId } = await f.run(rev);
  await f.until('complete');
  const paid = prompts.length;
  expect(paid).toBeGreaterThan(0);
  const head = f.service.head();
  expect(head).toMatchObject({ mapRunId: runId, lastCompleteRunId: runId, counts: { issues: 1 }, needsRecheck: 0 });
  expect(head.progress).toMatchObject({ checkedAreas: head.progress!.totalAreas, remainingChunks: 0, starts: paid, route: { runner: 'claude', model: 'opus' } });
  expect(f.conn.prepare("SELECT count(*) AS n FROM domain_events WHERE kind = 'architecture.audit_ready'").get()).toEqual({ n: 1 });
  expect(f.conn.prepare("SELECT body FROM agent_mail").all()).toEqual([{ body: expect.stringContaining('1 open issues') }]);
  const issues = await f.service.get({ op: 'issues', snapshot: head.snapshot });
  if (issues.op !== 'issues') throw new Error('unexpected op');
  const [issue] = issues.data.items;
  const detail = await f.service.get({ op: 'detail', snapshot: head.snapshot, id: issue!.id });
  expect(detail.op === 'detail' && detail.data).toMatchObject({ kind: 'Duplicate logic', status: 'open', where: { total: 2 }, moduleIds: { total: 2 }, concernIds: { total: 1 } });
  const concerns = await f.service.get({ op: 'concerns', snapshot: head.snapshot });
  expect(concerns.op === 'concerns' && concerns.data.items.find(c => c.state === 'split')).toMatchObject({ overlay: { issueCount: 1 } });
  const modules = await f.service.get({ op: 'modules', snapshot: head.snapshot });
  expect(modules.op === 'modules' && modules.data.items.find(m => m.label === 'API')).toMatchObject({ role: 'Does one job for the project.', roleSource: 'review', overlay: { issueCount: 1 } });

  // The owner's choice survives the next review, which has nothing new to ask.
  const expected = { rev: issue!.rev, snapshot: head.snapshot, status: 'open' as const };
  await f.service.act({ op: 'ignore', id: issue!.id, expected, reason: 'Planned for later', expiresOn: '2099-01-01' }, owner);
  expect(f.service.head().counts.issues).toBe(0);
  commit(f.repo, { 'README.md': 'Unrelated words' });
  const again = await f.run(rev);
  await f.until('complete');
  expect(f.service.head()).toMatchObject({ mapRunId: again.runId, counts: { issues: 0 } });
  expect(prompts).toHaveLength(paid);
});

test('pause and stop reach paused with fresh signals each time, and Resume continues from there', async () => {
  let release = () => {};
  let open = false;
  const { options } = reviewing();
  const f = fixture({ ...options, strictLease: async (work, signal) => {
    // A full slot queue: only leaving it, or a slot, ends the wait.
    if (!open) await new Promise<void>((resolve, reject) => {
      release = resolve;
      const leave = () => reject(new Error('left the queue'));
      if (signal?.aborted) leave();
      else signal?.addEventListener('abort', leave, { once: true });
    });
    return work({ leaseId: 'lease-1', budget: undefined, waitMs: 0, lost: new AbortController().signal });
  } });
  knownWindow(f.conn);
  const rev = await f.enable();
  f.service.start();
  const { runId } = await f.run(rev);
  await f.until('reviewing');
  expect(f.service.railState()).toMatchObject({ runId, state: 'reviewing' });
  expect(await f.run(rev)).toMatchObject({ runId, joined: true });
  for (const op of ['pause', 'cancel', 'pause'] as const) {
    const held = await f.service.act({ op, runId, expectedRev: f.progress().rev }, owner);
    expect('result' in held && held.result).toMatchObject({ state: 'pausing' });
    await f.until('paused');
    expect(f.progress()).toMatchObject({ canResume: true, mayHaveSpent: false, starts: 0 });
    expect([null, 'stopped']).toContain(f.progress().reason);
    await expect(f.service.act({ op: 'resume', runId, expectedRev: 0 }, owner)).rejects.toThrow('stale_run');
    await f.service.act({ op: 'resume', runId, expectedRev: f.progress().rev }, owner);
    await f.until('reviewing');
  }
  open = true;
  release();
  await f.until('complete');
});

test('closing waits for the run, keeps free work queued, and the next start finishes it', async () => {
  const f = fixture();
  const rev = await f.enable();
  const { runId } = await f.run(rev);
  // Accepted before the host was ready: nothing runs yet, but the engine asks to stay awake for it.
  expect([f.progress().state, f.service.nextScheduleAt()]).toEqual(['queued', 1_000_000]);
  f.service.start();
  await f.until('scanning');
  await f.service.close();
  expect(f.progress()).toMatchObject({ runId, state: 'queued' });
  await expect(f.service.act({ op: 'run', expectedRev: rev }, owner)).rejects.toThrow('stale_run');
  const next = f.create();
  next.recover();
  next.start();
  await f.until('paused', next);
  expect(next.head()).toMatchObject({ mapRunId: runId, commitSha: f.pin });
  await next.close();
});

test('a request cut off by a crash is never repeated until the owner agrees', async () => {
  let hang = true;
  const { options, prompts } = reviewing(prompt => hang ? new Promise<never>(() => {}) : careful(prompt));
  const f = fixture(options);
  knownWindow(f.conn);
  const rev = await f.enable();
  f.service.start();
  const { runId } = await f.run(rev);
  await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 5_000 });
  await f.service.close();
  expect(f.progress()).toMatchObject({ state: 'paused', reason: 'interrupted', mayHaveSpent: true, canResume: true });
  hang = false;
  const next = f.create();
  next.recover();
  next.start();
  expect(next.nextScheduleAt()).toBeNull();
  expect(prompts).toHaveLength(1);
  await next.act({ op: 'resume', runId, expectedRev: next.head().progress!.rev }, owner);
  await f.until('complete', next);
  expect(prompts[1]).toBe(prompts[0]);
  await next.close();
});

test('a branch that cannot be read fails with a reason, and the next run starts clean', async () => {
  const f = fixture();
  f.conn.prepare("UPDATE project_settings SET target_branch = 'gone' WHERE id = 1").run();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const rev = await f.enable();
  f.service.start();
  await f.run(rev);
  await f.until('failed');
  expect(f.progress()).toMatchObject({ reason: 'target_unavailable', canResume: false });
  f.conn.prepare("UPDATE project_settings SET target_branch = 'main' WHERE id = 1").run();
  await f.run(rev);
  await f.until('paused');
  expect(f.service.head().commitSha).toBe(f.pin);
});

test('a finished milestone queues one run inside the real dispatcher transaction, only for the target branch', async () => {
  const f = fixture();
  const store = new DomainEventsStore(f.conn, f.blobs);
  const routes = listeners(f.conn, f.blobs, f.service);
  // The payload that `pipeline/fsm` and `git/milestone-branch` record.
  const reached = async (occurrence: string, target: string) => {
    const configRevision = f.service.head().configRev;
    f.conn.transaction(() => store.record({ kind: 'milestone.target_reached', subject: 'm1', occurrence, occurredAt: 1, schemaVersion: 1, payload: { target } } as never,
      [{ listener: 'audit:milestone_completed', destination: 'architecture', configRevision }] as never));
    await dispatchPending(f.conn, f.blobs, routes);
    return f.conn.prepare("SELECT state FROM event_deliveries WHERE listener = 'audit:milestone_completed' ORDER BY rowid DESC LIMIT 1").get();
  };
  expect(f.service.auditSubscription('milestone_completed').revision('architecture')).toBeNull();
  await f.enable(true);
  expect(await reached('1', 'other')).toEqual({ state: 'skipped' });
  expect(f.service.railState()).toBeNull();
  expect(await reached('2', 'main')).toEqual({ state: 'delivered' });
  const { runId } = f.progress();
  expect(f.progress()).toMatchObject({ state: 'queued', source: 'milestone' });
  expect(await reached('3', 'main')).toEqual({ state: 'delivered' });
  expect(f.progress().runId).toBe(runId);
  f.service.start();
  await f.until('paused');
  expect(f.service.head().mapRunId).toBe(runId);
});
