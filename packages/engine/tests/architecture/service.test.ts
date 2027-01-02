import { RPC_CATALOG } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, openProjectDatabase, sweepOrphanBlobs } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { listeners } from '../../src/events/listeners';
import type { SpawnRunner } from '../../src/acp/session';
import { BACKGROUND_OWNER, ChatReads } from '../../src/views/chat-reads';
import { mockRunner } from '../_helpers/acp';
import { dispatchPending } from '../_helpers/assembled';
import { testEngine } from '../_helpers/views';
import { compileArchitectureIr } from '../../src/architecture/archify-layout-compiler';
import { createEngineExplainModel, type EngineExplainModelOptions, type ExplainModelCall } from '../../src/architecture/archify-model';
import { readAuditSchedule } from '../../src/architecture/archify-store';
import { runArchifyStaticScan } from '../../src/architecture/archify-worker';
import { ArchitectureService, architectureHandlers, type ArchitectureServiceOptions } from '../../src/architecture/service';

const owner = { actor: 'owner', trusted: true } as const;
const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const done of cleanups.splice(0).reverse()) await done();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type ScanRunner = NonNullable<ArchitectureServiceOptions['scanRunner']>;

/** Every service gets a copy of one committed repo, so its pinned commit is scanned once. */
const scans = new Map<string, ReturnType<typeof runArchifyStaticScan>>();

const scanNow: ScanRunner = async (input) => {
  const key = JSON.stringify([input.commitSha, input.owners]);
  const res = (input.commitSha ? scans.get(key) : undefined) ?? runArchifyStaticScan(input);
  if (input.commitSha) scans.set(key, res);
  return structuredClone({ scan: res.scan, precompiledLayouts: res.precompiledLayouts });
};

const commitAll = (repoDir: string, message: string) => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};

let seed: { readonly dir: string; readonly pin: string } | undefined;
afterAll(() => {
  if (seed) rmSync(seed.dir, { recursive: true, force: true });
});

function seedRepo() {
  if (seed) return seed;
  const dir = mkdtempSync(join(tmpdir(), 'relay-arch-seed-'));
  mkdirSync(join(dir, 'packages', 'core', 'src'), { recursive: true });
  mkdirSync(join(dir, 'packages', 'storage', 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'svc', type: 'module' }));
  writeFileSync(join(dir, 'packages', 'storage', 'src', 'db.ts'), 'export const readDb = () => 1;\n');
  writeFileSync(join(dir, 'packages', 'core', 'src', 'api.ts'), "import { readDb } from '../../storage/src/db';\nexport const run = () => readDb();\n");
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return (seed = { dir, pin: commitAll(dir, 'init') });
}

function makeService(callModel?: ExplainModelCall, scanRunner: ScanRunner = scanNow) {
  const root = mkdtempSync(join(tmpdir(), 'relay-arch-svc-'));
  dirs.push(root);
  const repoDir = join(root, 'repo');
  const projectDir = join(root, 'project');
  mkdirSync(projectDir, { recursive: true });
  const { dir, pin } = seedRepo();
  cpSync(dir, repoDir, { recursive: true });

  let clock = 1_000_000;
  const conn = openProjectDatabase(join(projectDir, 'project.db'));
  const blobs = new BlobStore(join(projectDir, 'blobs'));
  const service = new ArchitectureService({
    conn,
    blobs,
    projectDir,
    repoDir,
    now: () => clock,
    snapshots: () => ({ config: null, workflows: null, quota: null }),
    ...(callModel ? { callModel } : {}),
    scanRunner,
    layoutRunner: async (ir) => compileArchitectureIr(ir),
  });
  cleanups.push(async () => {
    await service.close();
    conn.db.close();
  });
  return { conn, blobs, repoDir, projectDir, pin, service, advance: (ms: number) => { clock += ms; } };
}

type Conn = ReturnType<typeof makeService>['conn'];

const openReviews = (conn: Conn) =>
  conn.prepare("SELECT work_key AS runId FROM lead_background WHERE kind = 'review'").all().map((row) => (row as { runId: string }).runId);

const cardOf = (conn: Conn, runId: string) => {
  const row = conn.prepare('SELECT payload_json AS payload FROM items WHERE item_key = ?').get(`architecture:${runId}`) as { payload: string };
  const payload = JSON.parse(row.payload) as { state: string; text: string };
  return { state: payload.state, ...(JSON.parse(payload.text) as { error?: string }) };
};

const openLead = (conn: Conn) =>
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'idle', 1, 1)").run();

const answerEverything = () => vi.fn<ExplainModelCall>(async (prompt) => ({
  ok: true,
  text: JSON.stringify(prompt.includes('Summarize each software module')
    ? { modules: [{ id: 'packages-core-src', plainRole: 'API layer.', subsystem: 'Core', cohesion: 'clean', concerns: [], mixedFinding: null }] }
    : { findings: [] }),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A scan that waits until the test lets it go on. */
function heldScan() {
  const gate = deferred();
  const started = deferred();
  const run = vi.fn<ScanRunner>(async (input) => {
    started.resolve();
    await gate.promise;
    return scanNow(input);
  });
  return { run, started: started.promise, release: () => gate.resolve() };
}

const turnOn = async (service: ArchitectureService) =>
  (await service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone: false }, owner)).head.configRev;

const startRun = async (service: ArchitectureService, expectedRev: number) => {
  const reply = await service.act({ op: 'run', expectedRev }, owner);
  if (reply.op !== 'run') throw new Error('expected a run');
  return reply.result;
};

test('a scan that fails settles its review as failed with the real reason and keeps the last good map beside it', async () => {
  let broken = false;
  const callModel = answerEverything();
  const { conn, service } = makeService(callModel, async (input) => {
    if (broken) throw new Error('The disk is full.');
    return scanNow(input);
  });
  openLead(conn);
  const rev = await turnOn(service);
  await service.act({ op: 'scan_static' }, owner);
  broken = true;
  const { runId } = await startRun(service, rev);
  await service.waitForIdle();

  expect(callModel).not.toHaveBeenCalled();
  expect(service.head().progress).toMatchObject({ runId, state: 'failed', message: 'The disk is full.', canResume: true });
  expect(service.railState()).toBeNull();
  expect(cardOf(conn, runId)).toMatchObject({ state: 'failed', error: 'The disk is full.' });
  expect(openReviews(conn)).toEqual([]);
  const map = await service.get({ op: 'diagram' });
  expect(map.op === 'diagram' && map.data).toMatchObject({ status: 'ready', error: 'The disk is full.' });

  // Resuming a review that never got its map scans again, as the same review.
  broken = false;
  const { rev: expectedRev } = service.head().progress!;
  await service.act({ op: 'resume', runId, expectedRev }, owner);
  await service.waitForIdle();
  expect(service.head().progress).toMatchObject({ runId, state: 'complete' });
  expect(cardOf(conn, runId).state).toBe('completed');
  const healed = await service.get({ op: 'diagram' });
  expect(healed.op === 'diagram' && healed.data.error).toBeNull();
});

test('a review joins a map scan already under way instead of giving up', async () => {
  const scan = heldScan();
  const { service } = makeService(answerEverything(), scan.run);
  const rev = await turnOn(service);
  const mapping = service.act({ op: 'scan_static' }, owner);
  await scan.started;
  const first = await startRun(service, rev);
  expect(await startRun(service, rev)).toEqual({ runId: first.runId, state: 'scanning', joined: true });
  scan.release();
  await mapping;
  await service.waitForIdle();
  expect(scan.run).toHaveBeenCalledTimes(1);
  expect(service.head().progress).toMatchObject({ runId: first.runId, state: 'complete' });
});

test.each(['cancel', 'configure'] as const)('%s during the scan stops the review before any AI call, and it can be resumed', async (op) => {
  const scan = heldScan();
  const callModel = answerEverything();
  const { conn, service } = makeService(callModel, scan.run);
  openLead(conn);
  let rev = await turnOn(service);
  const { runId } = await startRun(service, rev);
  await scan.started;
  const progress = service.head().progress!;
  expect(progress).toMatchObject({ runId, state: 'scanning' });
  expect(service.railState()).toMatchObject({ runId, state: 'scanning' });

  if (op === 'configure') rev = (await service.act({ op, expectedRev: rev, enabled: false, afterMilestone: false }, owner)).head.configRev;
  else {
    for (const stale of [{ runId: 'another', expectedRev: progress.rev }, { runId, expectedRev: progress.rev + 1 }]) {
      await expect(service.act({ op, ...stale }, owner)).rejects.toThrow('stale_run');
    }
    const reply = await service.act({ op, runId, expectedRev: progress.rev }, owner);
    expect(reply).toMatchObject({ result: { runId, state: 'paused' } });
  }
  expect(service.head().progress).toMatchObject({ runId, state: 'paused', canResume: true });
  expect(service.railState()).toBeNull();
  expect(cardOf(conn, runId).state).toBe('paused');
  expect(openReviews(conn)).toEqual([]);

  scan.release();
  await service.waitForIdle();
  expect(callModel).not.toHaveBeenCalled();
  expect(service.head().progress).toMatchObject({ runId, state: 'paused' });

  if (op === 'configure') await service.act({ op, expectedRev: rev, enabled: true, afterMilestone: false }, owner);
  await service.act({ op: 'resume_enrich' }, owner);
  await service.waitForIdle();
  expect(service.head().progress).toMatchObject({ runId, state: 'complete' });
  expect(cardOf(conn, runId).state).toBe('completed');
});

test('a review paused during its AI part resumes under its own id without repeating what it finished', async () => {
  const asked = deferred();
  let hold = true;
  const callModel = vi.fn<ExplainModelCall>((_prompt, signal) => {
    if (!hold) return answerEverything()(_prompt, signal);
    asked.resolve();
    return new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ ok: false, reason: 'error', message: 'stopped' }), { once: true }));
  });
  const { conn, service } = makeService(callModel);
  openLead(conn);
  const { runId } = await startRun(service, await turnOn(service));
  await asked.promise;
  const { rev, startedAt } = service.head().progress!;
  await service.act({ op: 'pause', runId, expectedRev: rev }, owner);
  hold = false;
  // Resumed at once, while the stopped call is still winding down.
  const resumed = await service.act({ op: 'resume', runId, expectedRev: service.head().progress!.rev }, owner);
  expect(resumed).toMatchObject({ result: { runId, state: 'reviewing', joined: false } });
  await service.waitForIdle();
  expect(service.head().progress).toMatchObject({ runId, state: 'complete', startedAt });
  expect(cardOf(conn, runId).state).toBe('completed');
  expect(openReviews(conn)).toEqual([]);
});

test('time spent paused is not counted on resume, and a fresh run replaces a paused one from zero', async () => {
  let asked = deferred();
  const callModel = vi.fn<ExplainModelCall>((_prompt, signal) => {
    asked.resolve();
    return new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ ok: false, reason: 'error', message: 'stopped' }), { once: true }));
  });
  const { service, advance } = makeService(callModel);
  const rev = await turnOn(service);
  const { runId } = await startRun(service, rev);
  await asked.promise;
  const elapsed = () => service.head().asOf - service.head().progress!.startedAt;
  const pause = async () => {
    await service.act({ op: 'pause_enrich' }, owner);
    await service.waitForIdle();
  };

  advance(20_000);
  await pause();
  advance(30 * 60_000);
  asked = deferred();
  await service.act({ op: 'resume_enrich' }, owner);
  await asked.promise;
  expect(elapsed()).toBe(20_000);
  expect(service.railState()).toMatchObject({ runId, startedAt: service.head().progress!.startedAt });

  advance(5_000);
  await pause();
  advance(30 * 60_000);
  asked = deferred();
  const fresh = await startRun(service, rev);
  expect(fresh).toMatchObject({ state: 'scanning', joined: false });
  expect(fresh.runId).not.toBe(runId);
  expect(service.head().progress).toMatchObject({ runId: fresh.runId, checkedAreas: 0, totalAreas: null, message: null });
  expect(elapsed()).toBe(0);
});

test('a disabled project blocks scans and AI, then the free scan spends no tokens and a run updates the Lead Chat card', async () => {
  const modelSpy = answerEverything();
  const { conn, pin, service } = makeService(modelSpy);
  const handlers = architectureHandlers(service);

  const initial = await handlers['architecture.get']({ op: 'summary' });
  expect(RPC_CATALOG['architecture.get'].output.parse(initial)).toEqual(initial);
  expect(initial.head).toMatchObject({ enabled: false, afterMilestone: false, commitSha: null, scannedAt: null });
  expect(readAuditSchedule(conn)).toBeNull();

  // Disabled gating: no free scan, no full AI run, no explain while Architecture is off!
  await expect(service.act({ op: 'scan_static' }, owner)).rejects.toThrow('disabled');
  await expect(service.act({ op: 'run', expectedRev: 0 }, owner)).rejects.toThrow('disabled');
  await expect(service.act({ op: 'resume_enrich' }, owner)).rejects.toThrow('disabled');
  await expect(service.act({ op: 'explain', question: 'How does this work?' }, owner)).rejects.toThrow('disabled');

  // Untrusted caller rejected
  await expect(service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone: false }, { actor: 'worker', trusted: false })).rejects.toThrow('forbidden');
  await expect(service.act({ op: 'explain', question: 'Hi' }, { actor: 'worker', trusted: false })).rejects.toThrow('forbidden');

  // Configure updates revision and schedule cleanly
  const saved = await service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone: true }, owner);
  expect(saved.head).toMatchObject({ enabled: true, afterMilestone: true });
  expect(readAuditSchedule(conn)).toMatchObject({ afterMilestone: true, active: true, lastCompleteRunId: null });
  await expect(service.act({ op: 'configure', expectedRev: 0, enabled: false, afterMilestone: false }, owner)).rejects.toThrow('stale_config');

  openLead(conn);
  const rev = saved.head.configRev;

  // Free static scan never touches the AI model
  const staticRes = await service.act({ op: 'scan_static' }, owner);
  expect(staticRes.op === 'scan_static' && staticRes.result.status).toBe('ready');
  expect(modelSpy).not.toHaveBeenCalled();

  // Explicit Rescan / Run executes unified Stage-1 + Stage-2 and updates Lead Chat review card
  const runRes = await service.act({ op: 'run', expectedRev: rev }, owner);
  expect(runRes.op).toBe('run');
  const runId = runRes.op === 'run' ? runRes.result.runId : '';
  await service.waitForIdle();

  expect(modelSpy).toHaveBeenCalled();
  expect(service.head()).toMatchObject({ commitSha: pin, lastCompleteRunId: runId, progress: { runId, state: 'complete' } });
  expect(service.railState()).toBeNull();
  expect(readAuditSchedule(conn)?.lastCompleteRunId).toBeTruthy();

  const card = conn.prepare('SELECT payload_json AS payload FROM items WHERE item_key = ?').get(`architecture:${runId}`) as { payload: string } | undefined;
  expect(card).toBeTruthy();
  expect(JSON.parse(card!.payload)).toMatchObject({ noticeKind: 'architecture_review', state: 'completed' });
  expect(openReviews(conn)).toEqual([]);

  // The summary counts every module in its real layer.
  const summary = await service.get({ op: 'summary' });
  if (summary.op !== 'summary') throw new Error('expected a summary');
  const { layers, moduleCount } = summary.data;
  expect(moduleCount).toBe(2);
  expect(layers.reduce((sum, layer) => sum + layer.moduleCount, 0)).toBe(moduleCount);
  expect(layers.find((layer) => layer.id === 'data')?.moduleCount).toBe(1);
});

test('recover pauses interrupted runs and milestone.target_reached runs only when afterMilestone is enabled', async () => {
  const modelSpy = answerEverything();
  const { conn, blobs, service } = makeService(modelSpy);

  // Seed an interrupted in-flight Stage-2 run -> recover() settles it to paused
  conn.prepare(
    `INSERT INTO architecture_stage2_runs (id, run_id, commit_sha, state, phase, done, total, failed, error, started_at, current_item, phases_json, updated_at)
     VALUES (1, 'interrupted-1', 'abc', 'running', 'modules', 1, 4, 0, NULL, 100, 'core', NULL, 200)`,
  ).run();
  service.recover();
  const row = conn.prepare('SELECT state, error FROM architecture_stage2_runs WHERE id = 1').get() as { state: string; error: string };
  expect(row.state).toBe('paused');
  expect(row.error).toContain('restarted');
  // Settling is not activity: the time the engine was down is not counted when the review resumes.
  expect(conn.prepare('SELECT updated_at AS at FROM architecture_stage2_runs WHERE id = 1').get()).toMatchObject({ at: 200 });
  // The service reads the settled state too, not the one it was built over.
  expect(service.head().progress).toMatchObject({ runId: 'interrupted-1', state: 'paused', reason: 'interrupted', canResume: true });
  expect(service.railState()).toBeNull();

  // Enable afterMilestone and fire milestone.target_reached for main -> runs unified review!
  service.start();
  const cfg = await service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone: true }, owner);
  const events = new DomainEventsStore(conn, blobs);
  conn.transaction(() => {
    events.record(
      { kind: 'milestone.target_reached', subject: 'm1', occurrence: 'm1:1', occurredAt: 1_000_005, schemaVersion: 1, payload: { milestoneId: 'm1', target: 'main' } },
      [{ listener: 'audit:milestone_completed', destination: 'architecture', configRevision: cfg.head.configRev }],
    );
  });
  await dispatchPending(conn, blobs, listeners(conn, blobs, service));
  await service.waitForIdle();
  expect(modelSpy).toHaveBeenCalled();
});

/** Adds enough packages to the repo that the module review alone has 9 units (8 modules each). */
function growRepo(repoDir: string): string[] {
  const names = Array.from({ length: 64 }, (_, n) => `p${n}`);
  for (const name of names) {
    mkdirSync(join(repoDir, 'packages', name, 'src'), { recursive: true });
    writeFileSync(join(repoDir, 'packages', name, 'src', 'index.ts'), `export const ${name} = 1;\n`);
  }
  commitAll(repoDir, 'grow');
  return [...names, 'core', 'storage'].map((name) => `packages-${name}-src`);
}

const reviewRow = (conn: Conn) => {
  const row = conn.prepare('SELECT state, error, phases_json AS phases FROM architecture_stage2_runs WHERE id = 1').get() as
    { state: string; error: string; phases: string };
  return { ...row, phases: JSON.parse(row.phases) as Record<'modules' | 'concerns', { state: string; done: number; total: number | null }> };
};

test.each([
  ['three failures in a row', 'error', 'after 3 failures in a row: Runner crashed.', 7],
  ['a spent quota', 'over_quota', 'cannot be used: Runner crashed.', 5],
] as const)('arch-circuit-breaker: %s stops a 9-unit review early and keeps finished work', async (_name, reason, error, mostCalls) => {
  let ids: string[] = [];
  let calls = 0;
  const callModel = vi.fn<ExplainModelCall>(async () => {
    calls += 1;
    if (calls > 1) return { ok: false, reason, message: 'Runner crashed.' };
    return { ok: true, text: JSON.stringify({ modules: ids.map((id) => ({ id, plainRole: 'A part.', cohesion: 'clean', concerns: [] })) }) };
  });
  const { conn, repoDir, service } = makeService(callModel);
  ids = growRepo(repoDir);
  const { runId } = await startRun(service, await turnOn(service));
  await service.waitForIdle();

  expect(callModel.mock.calls.length).toBeLessThanOrEqual(mostCalls);
  expect(service.head().progress).toMatchObject({ runId, state: 'failed', canResume: true });
  const row = reviewRow(conn);
  expect(row.error).toContain(error);
  expect(row.phases.modules).toMatchObject({ state: 'paused', done: 1, total: 9 });
  expect(row.phases.concerns).toMatchObject({ state: 'pending' });
});

// One model turn: how the AI reply is read, timed out and cleaned up after.

const engines: ReturnType<typeof testEngine>[] = [];
afterEach(async () => {
  for (const entry of engines.splice(0)) await entry.remove();
});

function turnEngine() {
  const engine = testEngine();
  engines.push(engine);
  return engine;
}

type Update = Readonly<Record<string, unknown>>;
const said = (sessionUpdate: string, text: string): Update => ({ sessionUpdate, content: { type: 'text', text } });

/** An Architecture model over a runner in memory that answers its one prompt with `updates`, then ends it with `stopReason`. */
function model(updates: readonly Update[], stopReason = 'end_turn', onRequest: (method: string) => void = () => undefined) {
  const engine = turnEngine();
  const spawn: SpawnRunner = () => {
    const runner = mockRunner(7100, {
      notification: () => undefined,
      request: async (method) => {
        onRequest(method);
        if (method === 'session/new') return { sessionId: 'arch-thread', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        for (const update of updates) runner.peer.notify('session/update', { sessionId: 'arch-thread', update });
        return { stopReason, usage: { inputTokens: 9, outputTokens: 4 } };
      },
    });
    return runner.child;
  };
  const snapshots = () => ({
    config: { settings: { architectureModel: { runner: 'claude', model: 'opus' } } }, workflows: null, quota: { subscriptions: null },
  }) as unknown as ReturnType<EngineExplainModelOptions['snapshots']>;
  const call = createEngineExplainModel({ conn: engine.conn, blobs: engine.blobs, projectDir: engine.dir, snapshots, spawn });
  return { call, conn: engine.conn, blobs: engine.blobs };
}

/** A model whose runner answers its prompt only when told to (or, like some runners, with `end_turn` as it is stopped). */
function slowModel(strictLease: NonNullable<EngineExplainModelOptions['strictLease']>) {
  const engine = turnEngine();
  const turn: { say?: (update: Update) => void; finish?: (() => void) | undefined } = {};
  const spawn: SpawnRunner = () => {
    const runner = mockRunner(7101, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'session/new') return { sessionId: 'arch-thread', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        turn.say = (update) => runner.peer.notify('session/update', { sessionId: 'arch-thread', update });
        return new Promise((resolve) => (turn.finish = () => resolve({ stopReason: 'end_turn' })));
      },
    });
    const kill = (): boolean => {
      const { finish } = turn;
      if (!finish) return runner.child.kill();
      turn.finish = undefined;
      finish();
      setImmediate(() => runner.child.kill());
      return true;
    };
    return { ...runner.child, kill };
  };
  const snapshots = () => ({
    config: { settings: { architectureModel: { runner: 'claude', model: 'opus' } } }, workflows: null, quota: { subscriptions: null },
  }) as unknown as ReturnType<EngineExplainModelOptions['snapshots']>;
  const call = createEngineExplainModel({ conn: engine.conn, blobs: engine.blobs, projectDir: engine.dir, snapshots, spawn, strictLease });
  return { call, turn };
}

const IDLE_MS = 120_000;
const flush = async (): Promise<void> => {
  for (let round = 0; round < 20; round += 1) await new Promise(setImmediate);
};

test.each(['keeps streaming', 'goes silent'])('arch-idle-timeout: the limit starts with the run slot and measures silence, for a turn that %s', async (how) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let grant = (): void => undefined;
    const slot = new Promise<void>((resolve) => (grant = resolve));
    const { call, turn } = slowModel(async (work) => (await slot, work()));
    const answer = call('Summarize');
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2);
    grant();
    await vi.waitFor(() => expect(turn.say).toBeDefined());
    if (how === 'goes silent') {
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      await expect(answer).resolves.toEqual({ ok: false, reason: 'timeout', message: 'Architecture AI request timed out.' });
      return;
    }
    for (const text of ['still ', 'at ', 'work']) {
      await vi.advanceTimersByTimeAsync(IDLE_MS * 0.75);
      turn.say!(said('agent_message_chunk', text));
      turn.say!(said('agent_thought_chunk', 'hmm'));
      await flush();
    }
    turn.finish!();
    await expect(answer).resolves.toEqual({ ok: true, text: 'still at work' });
  } finally {
    vi.useRealTimers();
  }
});

const SESSIONS = "SELECT parent_session_id AS parent, state, ended_at IS NOT NULL AS ended FROM sessions WHERE agent_name = 'Architecture'";

test('arch-cleans-temp-sessions: a background turn is never listed as a chat and closes its session, even when it fails', async () => {
  const during: unknown[] = [];
  const { call, conn, blobs } = model([said('agent_message_chunk', 'ok')], 'end_turn', (method) => {
    if (method === 'session/new' || method === 'session/prompt') during.push(conn.prepare(SESSIONS).all(), chats());
  });
  const chats = () => new ChatReads(conn, (hash) => blobs.read(hash)).list({ includeDone: true, archived: 'all' }).chats;
  await expect(call('Summarize')).resolves.toEqual({ ok: true, text: 'ok' });
  const hidden = [[{ parent: BACKGROUND_OWNER, state: 'open', ended: 0 }], []];
  expect(during).toEqual([...hidden, ...hidden]);
  expect(conn.prepare(SESSIONS).all()).toEqual([{ parent: BACKGROUND_OWNER, state: 'closed', ended: 1 }]);
  expect(chats()).toEqual([]);
  expect(conn.prepare('SELECT count(*) AS n FROM items').get()).toEqual({ n: 0 });
  expect(conn.prepare('SELECT state, input_tokens AS input FROM turns').all()).toEqual([{ state: 'done', input: 9 }]);

  const failed = model([said('agent_message_chunk', 'partial')], 'refusal');
  await expect(failed.call('Summarize')).resolves.toMatchObject({ ok: false, reason: 'error' });
  expect(failed.conn.prepare(SESSIONS).all()).toEqual([{ parent: BACKGROUND_OWNER, state: 'closed', ended: 1 }]);
  expect(failed.conn.prepare('SELECT count(*) AS n FROM items').get()).toEqual({ n: 0 });
});

test('arch-reads-acp-chunks: a complete message replaces its chunks, and a long one is read whole and leaves no blob behind', async () => {
  const text = 'x'.repeat(10_000);
  const long = model([said('agent_message_chunk', 'x'), said('agent_thought_chunk', 'hmm'), said('assistant_message', text)]);
  const stored = vi.spyOn(long.blobs, 'put');
  await expect(long.call('Summarize')).resolves.toEqual({ ok: true, text });
  expect(stored).toHaveBeenCalled();
  expect(long.blobs.list()).toEqual([]);
  expect(sweepOrphanBlobs(long.conn, long.blobs)).toBe(0);

  // A complete agent message replaces the chunks before it the same way.
  const short = model([said('agent_message_chunk', '{"ok"'), said('agent_message', '{"ok":true}')]);
  await expect(short.call('Summarize')).resolves.toEqual({ ok: true, text: '{"ok":true}' });
});
