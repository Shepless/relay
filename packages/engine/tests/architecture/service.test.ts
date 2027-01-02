import { RPC_CATALOG } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { listeners } from '../../src/events/listeners';
import { dispatchPending } from '../_helpers/assembled';
import { compileArchitectureIr } from '../../src/architecture/archify-layout-compiler';
import type { ExplainModelCall } from '../../src/architecture/archify-model';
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

const scanNow: ScanRunner = async (input) => {
  const res = runArchifyStaticScan(input);
  return { scan: res.scan, precompiledLayouts: res.precompiledLayouts };
};

function makeService(callModel?: ExplainModelCall, scanRunner: ScanRunner = scanNow) {
  const root = mkdtempSync(join(tmpdir(), 'relay-arch-svc-'));
  dirs.push(root);
  const repoDir = join(root, 'repo');
  const projectDir = join(root, 'project');
  mkdirSync(join(repoDir, 'packages', 'core', 'src'), { recursive: true });
  mkdirSync(join(repoDir, 'packages', 'storage', 'src'), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'svc', type: 'module' }));
  writeFileSync(join(repoDir, 'packages', 'storage', 'src', 'db.ts'), 'export const readDb = () => 1;\n');
  writeFileSync(join(repoDir, 'packages', 'core', 'src', 'api.ts'), "import { readDb } from '../../storage/src/db';\nexport const run = () => readDb();\n");

  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
  const pin = git('rev-parse', 'HEAD');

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

test.each(['pause', 'cancel', 'configure'] as const)('%s during the scan stops the review before any AI call, and it can be resumed', async (op) => {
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

test('the summary counts every module in its real layer', async () => {
  const { service } = makeService();
  await turnOn(service);
  await service.act({ op: 'scan_static' }, owner);
  const reply = await service.get({ op: 'summary' });
  if (reply.op !== 'summary') throw new Error('expected a summary');
  const { layers, moduleCount } = reply.data;
  expect(moduleCount).toBe(2);
  expect(layers.reduce((sum, layer) => sum + layer.moduleCount, 0)).toBe(moduleCount);
  expect(layers.find((layer) => layer.id === 'data')?.moduleCount).toBe(1);
});

test('disabled project serves summary/diagram safely, enforces configure revisions, and blocks scan/run/explain', async () => {
  const { conn, service } = makeService();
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
});

test('scan_static spends zero AI tokens, while run executes Stage-1 + Stage-2 and updates Lead Chat card', async () => {
  const modelSpy = vi.fn<ExplainModelCall>(async (prompt) => {
    if (prompt.includes('Summarize each software module')) {
      return {
        ok: true,
        text: JSON.stringify({
          modules: [{ id: 'packages-core-src', plainRole: 'Handles API calls.', subsystem: 'Core', cohesion: 'clean', concerns: [], mixedFinding: null }],
        }),
      };
    }
    return { ok: true, text: JSON.stringify({ findings: [] }) };
  });

  const { conn, pin, service } = makeService(modelSpy);
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'idle', 1, 1)").run();

  const cfg = await service.act({ op: 'configure', expectedRev: 0, enabled: true, afterMilestone: false }, owner);
  const rev = cfg.head.configRev;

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
});

test('recover pauses interrupted runs and milestone.target_reached runs only when afterMilestone is enabled', async () => {
  const modelSpy = vi.fn<ExplainModelCall>(async (prompt) => {
    if (prompt.includes('Summarize each software module')) {
      return { ok: true, text: JSON.stringify({ modules: [{ id: 'packages-core-src', plainRole: 'API layer.', subsystem: 'Core', cohesion: 'clean', concerns: [], mixedFinding: null }] }) };
    }
    return { ok: true, text: JSON.stringify({ findings: [] }) };
  });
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

/** Adds enough packages to the repo that the module review alone has 25 units (8 modules each). */
function growRepo(repoDir: string): string[] {
  const names = Array.from({ length: 198 }, (_, n) => `p${n}`);
  for (const name of names) {
    mkdirSync(join(repoDir, 'packages', name, 'src'), { recursive: true });
    writeFileSync(join(repoDir, 'packages', name, 'src', 'index.ts'), `export const ${name} = 1;\n`);
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir });
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'grow');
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
] as const)('arch-circuit-breaker: %s stops a 25-unit review early and keeps finished work', async (_name, reason, error, mostCalls) => {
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
  expect(row.phases.modules).toMatchObject({ state: 'paused', done: 1, total: 25 });
  expect(row.phases.concerns).toMatchObject({ state: 'pending' });
});
